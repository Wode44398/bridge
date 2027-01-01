<script>
  // 工作区的「子智能体」卡：正在看的线程派出的全部子智能体（谁派的谁缩进一层），点开看它的转录。
  // 转录压在列表之上，里面再点一个子智能体就再压一层；系统返回一层层退（从对话里直接点开的那一层除外，那该回对话）。
  import { t } from '../../../lib/i18n.js';
  import { workerMode } from '../../../lib/codex/agents/workflow.js';
  import { ui } from '../../../lib/state.svelte.js';
  import { pushBackLayer } from '../../../lib/nav.js';
  import { codexDock, popCodexAgent, closeCodexDock } from '../../../lib/dock.svelte.js';
  import { layout } from '../../../lib/layout.svelte.js';
  import { askFor, pendingFor, selectRequest } from '../../../lib/codex/agents/requests.svelte.js';
  import { codex, current, findModel, effortLabel } from '../../../lib/codex/store.svelte.js';
  import { rosterOf } from '../../../lib/codex/agents/roster.svelte.js';
  import { agentAlias, agentState, agentTree, stateText } from '../../../lib/codex/agents/view.js';
  import { agentName } from '../../../lib/codex/thread/words.js';
  import Icon from '../Icon.svelte';
  import AgentBrowser from './AgentBrowser.svelte';
  import AgentAction from './AgentAction.svelte';
  import AgentTranscript from './AgentTranscript.svelte';
  import StateMark from './StateMark.svelte';

  const sid = $derived(codex.sessionId);
  const roster = $derived(rosterOf(sid));
  const scope = $derived(codexDock.agentScope?.sid === sid ? codexDock.agentScope : null);

  const frame = $derived(codexDock.agentStack.at(-1));
  const top = $derived(frame?.agentId || frame || '');
  const agent = $derived.by(() => {
    const row = roster.index?.get(top);
    if (!row) return null;
    const no = frame?.no || agentTree(roster.list).findIndex(a => a.id === top) + 1;
    return { ...row, no };
  });
  const model = $derived(agent?.model ? [findModel(agent.model)?.name || agent.model, workerMode(agent, effortLabel)].filter(Boolean).join(' ') : '');
  const st = $derived(agent ? agentState(agent) : '');
  const pending = $derived(pendingFor(sid, top));
  const reviewing = $derived(layout.side && codex.view === 'threads' && pending && pending.qid === askFor(current())?.qid);
  function review() {
    if (!pending) return;
    selectRequest(pending.qid);
    codex.view = 'threads';
    if (!layout.side) closeCodexDock();
  }

  const drilled = $derived(codexDock.agentStack.length > codexDock.agentBase);
  $effect(() => { if (drilled) return pushBackLayer(popCodexAgent, { name: 'codex-agent' }); });
</script>

<!-- 手机上工作区挂在 .cx 外面：.cx-skin 把这一页的令牌带过来 -->
<div class="cx-skin ap" data-theme={ui.theme === 'light' ? 'light' : 'dark'}>
  <!-- 转录覆盖名册时保留组件，返回后筛选、展开态和滚动位置不丢。 -->
  {#key scope || sid}
    <AgentBrowser {sid} {scope} hidden={!!top}/>
  {/key}
  {#each codexDock.agentStack as entry, i}
    {#if typeof entry === 'object' && !entry.agentId}<AgentBrowser {sid} scope={entry} nested hidden={i !== codexDock.agentStack.length - 1}/>{/if}
  {/each}
  {#if top && typeof top === 'string'}
    <header class="ap-hd">
      <button type="button" class="ap-back" title={t('返回')} aria-label={t('返回')} onclick={popCodexAgent}><Icon name="back" /></button>
      {#if st}<StateMark state={st} />{/if}
      <b>{agent ? agentName(agent) : t('子智能体')}</b>
      <span class="ap-meta">{[agent ? agentAlias(agent) : '', model, !pending && st ? stateText(st) : ''].filter(Boolean).join(' · ')}</span>
      {#if pending}
        {@const label = pending.kind === 'perm' ? t('待批准') : t('待回复')}
        {#if reviewing}<span class="review">{label}</span>
        {:else}<button class="review" type="button" onclick={review}>{label}<Icon name="fwd" size={13}/></button>{/if}
      {/if}
      {#if agent}<AgentAction {sid} {agent} compact/>{/if}
    </header>
    {#if agent?.resumeBlocked === 'other-account'}
      <p class="blocked">{t('请将主对话切换回原 Codex 账号后继续工作流')}</p>
    {/if}
    {#key sid + top}<AgentTranscript {sid} id={top} />{/key}
  {/if}
</div>

<style>
  .ap { flex: 1; min-height: 0; display: flex; flex-direction: column; font: 13px/1.5 var(--font); color: var(--fg); }
  .ap-hd { flex: none; min-width: 0; display: flex; align-items: center; gap: 8px; padding: 4px 14px 8px 8px; border-bottom: 1px solid var(--line1); }
  .ap-back { width: 30px; height: 30px; flex: none; display: grid; place-items: center; border-radius: 9px; color: var(--fg2); }
  .ap-back:hover { background: var(--fill3); color: var(--fg); }
  .ap-back :global(svg) { width: 18px; height: 18px; }
  .review { min-height: 42px; display:flex; align-items:center; gap:4px; flex:none; color:var(--fg); }
  .blocked { margin:0; padding:8px 16px; color:var(--fg2); background:var(--fill1); overflow-wrap:anywhere; }
  .review:focus-visible { outline:2px solid var(--focus); border-radius:6px; }
  @media(hover:hover) { button.review:hover { text-decoration:underline; } }
  .ap-hd b { flex: 0 1 auto; min-width: 3em; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ap-meta { flex: 1 1 0; min-width: 0; color: var(--fg3); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  @media (pointer: coarse), (max-width: 640px) {
    .ap-back { width: 40px; height: 40px; }
    .ap-hd b { font-size: 15px; }
    .ap .ap-meta { font-size: 13px; }
  }
</style>
