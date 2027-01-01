<script>
  import { t, locale } from '../../lib/i18n.js';
  import { errText } from '../../lib/codex/store.svelte.js';
  import { cancelRecovery } from '../../lib/codex/store/sync.js';
  import Icon from './Icon.svelte';

  let { item } = $props();
  let busy = $state(false);
  let error = $state('');
  const title = $derived(item.reason === 'limit' ? t('等待额度重置')
    : item.reason === 'network' ? t('等待网络恢复') : t('等待恢复中断的任务'));
  const when = $derived(item.fireAt > 0 ? new Date(item.fireAt).toLocaleString(locale(), {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }) : '');
  // 同一轮可能经历几次网络退避。等待条目被服务端替换后，不保留之前的请求错误。
  $effect(() => { void item.fireAt; error = ''; });
  async function cancel() {
    if (busy) return;
    busy = true;
    error = '';
    try { await cancelRecovery(item); }
    catch (e) { error = errText(e, t('无法取消自动恢复')); }
    finally { busy = false; }
  }
</script>

<div class="note sq recovery" role="status">
  <span class="n-ico"><Icon name="clock" /></span>
  <div class="n-txt">
    <b>{title}</b>
    {#if when}<div class="n-sub">{t('预计于 {when} 重试', { when })}</div>{/if}
    {#if error}<div class="n-sub" role="alert">{error}</div>{/if}
  </div>
  <div class="n-act"><button class="tbtn" disabled={busy} aria-busy={busy} onclick={cancel}>{t('取消自动恢复')}</button></div>
</div>

<style>
  .recovery { flex-wrap: wrap; }
  .recovery .n-txt { flex-basis: 8em; }
  .recovery .n-act { margin-inline-start: auto; }
</style>
