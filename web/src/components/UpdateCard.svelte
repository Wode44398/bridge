<script>
  // 安卓 App 的更新卡（状态在 lib/updatePrompt.svelte.js）：浮在顶栏下面，不挡顶栏的按钮、不抢焦点。设置开着时不出，那里有完整的更新页。
  // 层级 290：低于统一查看器（300）与通知横幅，看图、看视频时不盖在画面上。
  import { fly } from 'svelte/transition';
  import { ui } from '../lib/state.svelte.js';
  import { reduced } from '../lib/palette/drive.js';
  import { t } from '../lib/i18n.js';
  import { updateCard as c, updateLater, updateNow } from '../lib/updatePrompt.svelte.js';

  const line = $derived(c.phase === 'ready' ? t('已下载') : c.phase === 'failed' ? t('下载失败') : t('正在下载… {n}%', { n: Math.round(c.pct * 100) }));
</script>

{#if c.open && !ui.settingsOpen}
  <section class="uc" aria-label={t('软件更新')} transition:fly={{ y: -24, duration: reduced() ? 0 : 260 }}>
    <div class="tx">
      <div class="tt">{t('新版本 {v}', { v: c.name })}</div>
      <div class="st" class:bad={c.phase === 'failed'} role="status">{line}</div>
    </div>
    <div class="ac">
      <button type="button" onclick={updateLater}>{t('稍后')}</button>
      <button type="button" class="go" disabled={c.wanted} onclick={updateNow}>{c.phase === 'failed' ? t('重试') : c.wanted ? t('下载后安装') : t('立即更新')}</button>
    </div>
    {#if c.phase === 'downloading'}<i class="pg" style:transform="scaleX({c.pct})"></i>{/if}
  </section>
{/if}

<style>
  .uc {
    position: fixed; z-index: 290; top: calc(var(--sat, 0px) + 60px); left: 50%; width: min(430px, calc(100vw - 20px)); margin-left: calc(min(430px, 100vw - 20px) / -2);
    box-sizing: border-box; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 12px; padding: 13px 12px 13px 18px;
    overflow: hidden; border-radius: 24px; background: var(--card); color: var(--text); box-shadow: 0 10px 30px rgba(0, 0, 0, .18), var(--card-shadow); font-family: var(--sans);
  }
  .tx { min-width: 0; flex: 1 1 120px; }
  .tt { font-size: 14.5px; font-weight: 600; line-height: 20px; }
  .st { margin-top: 1px; font-size: 13px; line-height: 18px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .st.bad { color: #c0392b; }
  :global([data-theme='dark']) .st.bad { color: #ff8a7a; }
  .ac { display: flex; gap: 6px; margin-left: auto; }
  button { min-height: 40px; padding: 0 15px; border: 0; border-radius: 20px; background: none; color: var(--text); font: 500 14px/20px var(--sans); white-space: nowrap; cursor: pointer; }
  button:active { opacity: .7; }
  button:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
  .go { background: var(--text); color: var(--card); }
  .go:disabled { opacity: .55; cursor: default; }
  .pg { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: var(--text); opacity: .5; transform-origin: 0 50%; transition: transform .3s linear; }
</style>
