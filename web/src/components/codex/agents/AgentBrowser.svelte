<script>
  import { untrack } from 'svelte';
  import { t } from '../../../lib/i18n.js';
  import { codex, findModel, effortLabel } from '../../../lib/codex/store.svelte.js';
  import { loadRoster, rosterOf } from '../../../lib/codex/agents/roster.svelte.js';
  import { agentAlias, agentTree, agentsOfTurn, agentState, stepText } from '../../../lib/codex/agents/view.js';
  import { agentName } from '../../../lib/codex/thread/words.js';
  import { canResumeAgent, canStopAgent } from '../../../lib/codex/agents/control.js';
  import { parentBusy } from '../../../lib/codex/agents/control.svelte.js';
  import { workerMode, asWorkflow, batchLabel, bindAgents, filterAgents, PAGE_SIZE, BATCH_SIZE, states, statusLabel, statusOf, tally } from '../../../lib/codex/agents/workflow.js';
  import { pushCodexAgent, popCodexAgent } from '../../../lib/dock.svelte.js';
  import WorkflowDetail from '../../claude/WorkflowDetail.svelte';
  import Icon from '../Icon.svelte';
  import StateMark from './StateMark.svelte';
  import AgentAction from './AgentAction.svelte';
  import './workflow.css';

  let { sid, scope = null, nested = false, hidden = false } = $props();
  const roster = $derived(rosterOf(sid));
  const turn = $derived(scope && !nested && codex.threads[sid]?.turns?.find(v => v.key === scope.turnKey || (scope.turnId && v.id === scope.turnId)));
  const refs = $derived(turn ? agentsOfTurn(turn, scope.base) : scope?.refs);
  let whole = $state(false);
  const scoped = $derived(!!refs && !whole);
  const list = $derived(scoped ? bindAgents(refs, roster.index) : bindAgents(agentTree(roster.list), null));
  const total = $derived(tally(list));
  const actionable = $derived(list.some(canStopAgent) || (!parentBusy(sid) && list.some(canResumeAgent)));
  const tool = $derived.by(() => {
    const data = asWorkflow(list, scoped ? scope.key : 'cx-all-' + sid, null, effortLabel);
    data.task.description = [
      t('{n} 个运行中', { n: total.running }),
      total.waiting && t('{n} 个等待中', { n: total.waiting }),
      roster.subagentLimit && t('内置并发上限 {n}', { n: roster.subagentLimit }),
    ].filter(Boolean).join(' · ');
    return data;
  });
  let status = $state(untrack(() => scope?.filter || 'all'));
  let phases = $state(untrack(() => !!scope && !scope.filter));
  let expanded = $state(false), query = $state(''), batch = $state(0), model = $state(''), page = $state(0);
  const models = $derived([...new Set(list.map(a => a.model).filter(Boolean))]);
  const matches = $derived(filterAgents(list, query, batch, model));
  const counts = $derived(tally(matches));
  const results = $derived(status === 'all' ? matches : matches.filter(a => statusOf(a) === status));
  const pages = $derived(Math.max(1, Math.ceil(results.length / PAGE_SIZE)));
  const current = $derived(Math.min(pages - 1, page));
  const visible = $derived(results.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE));
  let box = $state();
  function go(value = 0) {
    page = Math.max(0, Math.min(pages - 1, value));
    if (box) box.scrollTop = 0;
  }
  function clear() {
    query = ''; batch = 0; model = ''; status = 'all'; go();
  }
  // 进入转录后仍需要这次点选时的原序号，用于单项续跑，尤其是经过筛选的后续批次。
  function detail(a) { pushCodexAgent({ agentId: a.id, no: a.no }); }
  function summary(a) {
    return [agentAlias(a), a.status === 'running' && a.step ? stepText(a.step).filter(Boolean).join(' ') : statusLabel(statusOf(a)),
      a.model ? findModel(a.model)?.name || a.model : '', workerMode(a, effortLabel)].filter(Boolean).join(' · ');
  }
</script>

{#snippet rowAction(a)}
  <AgentAction {sid} agent={list[a.index]} compact/>
{/snippet}

<div class="browser cx-workflow" class:hidden>
  <div class="views">
    {#if nested}<button aria-label={t('返回')} onclick={popCodexAgent}><Icon name="back" size={16}/></button>{/if}
    <button aria-pressed={phases} onclick={() => phases = true}>{t('按批次')}</button>
    <button aria-pressed={!phases} onclick={() => phases = false}>{t('任务列表')}</button>
    <span class="spacer"></span>
    {#if scope && !nested}
      <button class="scope" onclick={() => { whole = !whole; clear(); }}>{scoped ? t('本轮') : t('整个会话')} {list.length}<Icon name="swap" size={14}/></button>
    {:else}
      <span>{t('共 {n} 个', { n: list.length })}</span>
    {/if}
  </div>
  {#if roster.error}
    <button class="retry" onclick={() => loadRoster(sid)}>{roster.error} · {t('重试')}</button>
  {/if}
  {#if !list.length}
    <p class="empty">{sid && !roster.loaded ? t('正在读取…') : t('此线程暂无子智能体')}</p>
  {:else if phases}
    <div class="items phases">
      <WorkflowDetail {tool} codex onAgent={a => detail(list[a.index])} agentAction={actionable ? rowAction : undefined}>
        {#snippet workflowActions()}
          <AgentAction {sid} {list}/>
        {/snippet}
      </WorkflowDetail>
    </div>
  {:else}
    <div class="search">
      <label>
        <Icon name="search" size={16}/>
        <input aria-label={t('搜索子智能体')} placeholder={t('搜索名称、编号或模型')} bind:value={query} oninput={() => go()}/>
        {#if query}<button aria-label={t('清空搜索')} onclick={() => { query = ''; go(); }}><Icon name="x" size={14}/></button>{/if}
      </label>
      <button class:active={expanded || batch || model} aria-expanded={expanded} aria-label={t('筛选')} onclick={() => expanded = !expanded}><Icon name="sliders" size={19}/></button>
    </div>
    {#if expanded}
      <div class="selectors">
        <select aria-label={t('派出批次')} bind:value={batch} onchange={() => go()}>
          <option value={0}>{t('全部批次')}</option>
          {#each Array(Math.ceil(list.length / BATCH_SIZE)) as _, i}
            <option value={i + 1}>{batchLabel(i + 1, list.length)}</option>
          {/each}
        </select>
        <select aria-label={t('模型')} bind:value={model} onchange={() => go()}>
          <option value="">{t('全部模型')}</option>
          {#each models as id}<option value={id}>{findModel(id)?.name || id}</option>{/each}
        </select>
      </div>
    {/if}
    <nav>
      {#each ['all', 'done', ...states.filter(s => s !== 'done' && (total[s] || s === status))] as s}
        <button aria-pressed={status === s} onclick={() => { status = s; go(); }}>{statusLabel(s)} {counts[s]}</button>
      {/each}
    </nav>
    <div class="items" bind:this={box}>
      {#each visible as a (a.id)}
        <div class="agent-row">
          <button class="entry" type="button" style:--depth={Math.min(a.depth || 0, 3)} onclick={() => detail(a)}>
            <StateMark state={agentState(a)}/>
            <span class="name"><b>{agentName(a)}</b><small>{summary(a)}</small></span>
            <span class="number">{a.no}</span><Icon name="fwd" size={13}/>
          </button>
          <AgentAction {sid} agent={a} compact/>
        </div>
      {:else}
        <div class="empty">{t('没有符合条件的任务')}<button onclick={clear}>{t('清除筛选')}</button></div>
      {/each}
    </div>
    {#if results.length > 1 && !parentBusy(sid) && results.some(canResumeAgent)}
      <div class="resume"><AgentAction {sid} list={results}/></div>
    {/if}
    {#if pages > 1}
      <div class="pager">
        <button disabled={!current} onclick={() => go(current - 1)} aria-label={t('上一页')}><Icon name="back" size={16}/></button>
        <select aria-label={t('页码')} value={current} onchange={e => go(+e.currentTarget.value)}>
          {#each Array(pages) as _, i}<option value={i}>{i + 1} / {pages}</option>{/each}
        </select>
        <button disabled={current === pages - 1} onclick={() => go(current + 1)} aria-label={t('下一页')}><Icon name="fwd" size={16}/></button>
      </div>
    {/if}
  {/if}
</div>

<style>
  .browser { display:flex; flex-direction:column; flex:1; min-width:0; min-height:0; padding-bottom:var(--sab,0px); font-variant-numeric:tabular-nums; }
  .browser.hidden { display:none; }
  .views, nav, .selectors, .search, .pager, .entry, label, .views button, .search button, .pager button { display:flex; align-items:center; gap:9px; }
  .views,nav { flex:none; border-bottom:1px solid var(--line1); padding-inline:14px; overflow:auto; scrollbar-width:none; white-space:nowrap; color:var(--fg2); gap:14px; }
  .views button,nav button { min-height:42px; border-bottom:2px solid transparent; }
  button[aria-pressed=true] { border-color:var(--fg); color:var(--fg); font-weight:500; }
  .scope { font-size:12px; gap:4px!important; }
  .spacer,.name,label,input { flex:1; min-width:0; }
  .search,.selectors { margin:10px 12px 0; }
  label, .search>button, select { border-radius:10px; background:var(--fill1); color:var(--fg2); padding:0 10px; height:37px; }
  label:focus-within { box-shadow:0 0 0 1px var(--focus); }
  input,select { font:inherit; border:none; }
  input { background:none; outline:none; color:var(--fg); }
  select { cursor:pointer; min-width:0; }
  option { color:var(--fg); background:var(--bg); }
  .selectors select { flex:1; }
  .search>button.active { color:var(--bg); background:var(--fg); }
  .items { flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; }
  .phases { padding:4px 5px 14px; }
  .agent-row,.resume { display:flex; align-items:center; padding-right:6px; }
  .resume { justify-content:center; border-top:1px solid var(--line1); }
  .entry { flex:1; min-width:0; padding:10px 8px 10px calc(14px + var(--depth)*12px); color:var(--fg2); text-align:left; }
  .name b,.name small { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .name b { font-weight:500; color:var(--fg); }
  .name small { font-size:12px; margin-top:3px; }
  .number { font:12px var(--mono); }
  .pager { justify-content:center; gap:16px; padding:5px; border-top:1px solid var(--line1); }
  .pager button { width:40px; height:38px; justify-content:center; }
  button:disabled { opacity:.4; cursor:default; }
  .empty,.retry { color:var(--fg2); text-align:center; padding:16px; overflow-wrap:anywhere; }
  .empty button { display:block; margin:10px auto; color:var(--fg); }
  @media(hover:hover){ .entry:hover, .pager button:hover { background:var(--fill1); } }
  @media(pointer:coarse),(max-width:640px){ .entry b { font-size:15px; } .entry small { font-size:13px; } .views button, nav button { min-height:44px; } }
</style>
