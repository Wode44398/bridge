<script>
  import { onDestroy } from 'svelte';
  import { t, tr } from '../../lib/i18n.js';
  import { codexApi } from '../../lib/codex/api.js';
  import { codex, openThread, refreshSessions, errText } from '../../lib/codex/store.svelte.js';
  import { cxPop, closePop } from '../../lib/codex/ui.svelte.js';
  import Icon from './Icon.svelte';

  let { session, disabled, onbusy } = $props();
  let checking = $state(false);
  let applying = $state(false);
  let status = $state(null);
  let error = $state('');
  let mounted = true;
  onDestroy(() => { mounted = false; });
  const current = () => mounted && cxPop.id === 'thread' && (cxPop.data?.id || codex.sessionId) === session;

  // 仅在显式检查时读取原生工具清单。打开普通菜单不必启动闲置账号的进程。
  async function check() {
    if (checking || disabled) return;
    checking = true;
    error = '';
    try {
      const data = await codexApi.toolsStatus(session);
      if (typeof data?.changed !== 'boolean') throw new Error(t('当前服务器不支持检查工具更新'));
      status = data;
    } catch (e) { status = null; error = errText(e, t('无法检查工具更新')); }
    finally { checking = false; }
  }

  async function upgrade() {
    if (disabled || applying || !current()) return;
    const selected = codex.sessionId;
    const existing = status.existingSessionId;
    applying = true;
    error = '';
    onbusy(true);
    try {
      // “打开”是只读动作。别的设备可能已归档该分支，或原线程已继续工作。
      const result = existing ? { sessionId: existing } : await codexApi.op('tools/upgrade', session);
      if (!result?.sessionId) throw new Error(t('无法更新工具'));
      if (result.sessionId === session) { status = { changed: false }; return; }
      await refreshSessions();
      // 另一条线程的菜单可能已经打开。保留新分支，但不能抢走当前焦点。
      if (!current() || codex.sessionId !== selected) return;
      if (existing && !codex.sessions.some(x => x.id === existing)) {
        status = null;
        error = t('分支已不可用，请重新检查。');
        return;
      }
      closePop('thread');
      codex.drawer = false;
      await openThread(result.sessionId);
    } catch (e) { error = errText(e, t('无法更新工具')); }
    finally { applying = false; if (mounted) onbusy(false); }
  }
</script>

<button class="mi" role="menuitem" disabled={disabled || checking} aria-busy={checking} aria-expanded={!!status} onclick={check}>
  <Icon name="sliders" class="mi-ico" />
  <span class="lb">{checking ? t('正在检查工具…') : t('检查工具更新')}</span>
  {#if status && !status.changed}<Icon name="check" class="mi-ico" />{/if}
</button>
{#if status || error}
  <div class="update" aria-live="polite">
    {#if status?.changed}
      <div>{t('新增 {a} · 变更 {b} · 移除 {c}', { a: status.added, b: status.updated, c: status.removed })}</div>
      {#if status.canUpgrade || status.existingSessionId}
        <p>{status.existingSessionId ? t('已有使用最新工具的分支。') : t('更新将在新分支中生效，保留历史记录与原会话。')}</p>
        <button class="tbtn pri" role="menuitem" disabled={disabled || checking} aria-busy={applying} onclick={upgrade}>
          {applying ? t('正在更新工具…') : status.existingSessionId ? t('打开已更新的分支') : t('更新工具并分叉')}
        </button>
      {:else}
        <p>{tr(status.reason || '') || t('请在线程空闲后重试。')}</p>
      {/if}
    {:else if status}<div>{t('工具清单已是最新')}</div>{/if}
    {#if error}<div role="alert">{error}</div>{/if}
  </div>
{/if}

<style>
  .update { padding: 2px 10px 10px 38px; color: var(--fg2); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
  p { margin: 4px 0 7px; color: var(--fg3); }
  [role="alert"] { margin-top: 4px; color: var(--warn); }
  @media (pointer: coarse) {
    .update .tbtn { min-height: 40px; }
  }
</style>
