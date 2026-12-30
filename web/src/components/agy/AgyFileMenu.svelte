<script>
  // 步骤里的文件与媒体的右键 / 长按菜单：整页只挂一份，条目由 lib/agy/seen-open.svelte.js 给
  import { closeFileMenu, fileMenu, fileMenuItems } from '../../lib/agy/seen-open.svelte.js';
  import { ATT_ICON, attLook } from '../../lib/agy/attach-look.js';
  import AgyContextMenu from './AgyContextMenu.svelte';

  const target = $derived(fileMenu.target);
  const path = $derived(target?.kind === 'seen' ? target.item.src : target?.path || '');
  const name = $derived(target?.kind === 'seen' ? target.item.name : path.split(/[\\/]/).filter(Boolean).pop() || path);
  const items = $derived(fileMenuItems(target));
  const icon = $derived(ATT_ICON[attLook({ name, kind: target?.folder ? 'folder' : target?.item?.kind }).glyph] || 'draft');
</script>

{#if target}
  {#key fileMenu.seq}
    <AgyContextMenu point={fileMenu.point} pointerId={fileMenu.pointerId} title={name} subtitle={path} headIcon={icon} {items} onClose={closeFileMenu} />
  {/key}
{/if}
