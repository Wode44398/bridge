<script lang="ts">
  // 菜单里工作组的几项（宿主给，见 lib/collab-host.svelte.ts 的 groupItems / headItems）：会话菜单里接在后面，组块头行单独一张。
  import type { GroupItem } from "../../../lib/collab-host.svelte.ts";
  import MenuItem from "../../ui/MenuItem.svelte";

  let { items, onclose }: { items: GroupItem[]; onclose: () => void } = $props();
</script>

{#each items as it (it.key)}
  <MenuItem label={it.label} disabled={it.busy} onclick={() => { onclose(); void it.run(); }}>
    {#snippet leading()}<span class="gi" aria-hidden="true">{@html it.svg}</span>{/snippet}
  </MenuItem>
{/each}

<style>
  .gi {
    display: inline-flex;
  }
  .gi :global(svg) {
    width: 17px;
    height: 17px;
  }
</style>
