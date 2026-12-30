<script>
  // 组块头行的菜单：规划者是别家的会话，本页没有它的线程菜单，只出工作组那几项（侧栏右键 / 手指长按原地松手，openPop 时 data 带 { gid }）。
  import { t } from '../../lib/i18n.js';
  import { codexCreateIn } from '../../lib/codex/store.svelte.js';
  import { cxPop, closePop } from '../../lib/codex/ui.svelte.js';
  import { groupHeadItems } from '../../lib/collab/groupActs.svelte.js';
  import Popover from './Popover.svelte';

  const items = $derived(cxPop.id === 'group' && cxPop.data?.gid ? groupHeadItems('codex', cxPop.data.gid, codexCreateIn()) : []);
</script>

<Popover id="group" side="bottom" align="start" width={220} label={t('工作组操作')}>
  <div class="pop-sec">
    {#each items as it (it.key)}
      <button class="mi" role="menuitem" disabled={it.busy} onclick={() => { closePop('group'); it.run(); }}>
        <span class="mi-ico gi" aria-hidden="true">{@html it.svg}</span><span class="lb">{it.label}</span>
      </button>
    {/each}
  </div>
</Popover>

<style>
  .gi { display: inline-flex; align-items: center; justify-content: center; }
  .gi :global(svg) { width: 17px; height: 17px; }
</style>
