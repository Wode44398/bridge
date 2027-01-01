<script>
  import { t } from '../../../lib/i18n.js';
  import { agentName } from '../../../lib/codex/thread/words.js';
  import { canResumeAgent, canStopAgent } from '../../../lib/codex/agents/control.js';
  import { controlAgents, parentBusy, submitting } from '../../../lib/codex/agents/control.svelte.js';

  let { sid, agent = null, list = null, compact = false } = $props();
  const stop = $derived(canStopAgent(agent) ? agent : null);
  const count = $derived(stop ? 0 : agent ? +canResumeAgent(agent) : list?.filter(canResumeAgent).length || 0);
  const submitted = $derived(submitting(sid, stop));
  const pending = $derived(!!submitted && (agent ? submitted.has(agent.id) : list?.some(a => submitted.has(a.id))));
  const text = $derived(stop ? t('停止') : t('从断点继续'));
  const name = $derived(agent && agentName(agent));
  const label = $derived(stop ? t('停止：{title}', { title: name })
    : agent ? t('从断点继续「{name}」', { name }) : t('从断点继续 {n} 项任务', { n: count }));
</script>

{#if sid && (stop || (count && !parentBusy(sid)))}
  <button class="agent-action" class:compact class:stop={!!stop} type="button"
    title={label} aria-label={label} aria-busy={pending} disabled={!!submitted}
    onclick={() => controlAgents(sid, stop, agent ? [agent] : list)}>
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
      {#if pending}<path d="M10 3a7 7 0 1 1-7 7" stroke-linecap="round"/>
      {:else if stop}<rect x="5" y="5" width="10" height="10" rx="2"/>
      {:else}<path d="M6 4.5v11l9-5.5z"/>{/if}
    </svg>
    {#if !compact}{text}{#if !agent}<span>{count}</span>{/if}{/if}
  </button>
{/if}

<style>
  .agent-action { flex:none; display:inline-flex; align-items:center; justify-content:center; gap:5px; min-height:34px; padding-inline:9px;
    color:var(--fg); border-radius:9px; font-size:13px; font-variant-numeric:tabular-nums; white-space:nowrap; }
  .agent-action.compact { width:34px; padding:0; color:var(--fg2); }
  .agent-action span { color:var(--fg2); }
  .agent-action:focus-visible { outline:2px solid var(--focus); outline-offset:-2px; }
  .agent-action:active { background:var(--fill2); }
  .agent-action:disabled { opacity:.55; cursor:default; }
  @media (hover:hover) {
    .agent-action:enabled:hover { background:var(--fill1); }
    .agent-action.stop:enabled:hover { color:var(--del); }
  }
  @media (prefers-reduced-motion:no-preference) { button[aria-busy=true] svg { animation:spin .8s linear infinite; } }
  @keyframes spin { to { transform:rotate(360deg); } }
  @media (pointer:coarse), (max-width:640px) {
    .agent-action { min-height:44px; }
    .agent-action.compact { width:44px; }
  }
</style>
