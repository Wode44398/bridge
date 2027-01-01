<script>
  import { getContext, untrack } from 'svelte';
  import { openCodexAgents, pushCodexAgent } from '../../../lib/dock.svelte.js';
  import { rosterOf } from '../../../lib/codex/agents/roster.svelte.js';
  import { agentsOfTurn } from '../../../lib/codex/agents/view.js';
  import { asWorkflow, bindAgents, measuredRate, statusLabel, tally } from '../../../lib/codex/agents/workflow.js';
  import { codexPrefs } from '../../../lib/codex/prefs.svelte.js';
  import { OPEN_AGENT } from './context.js';
  import WorkflowCard from '../../claude/WorkflowCard.svelte';
  import AgentAction from './AgentAction.svelte';
  import './workflow.css';

  let { turn, sid = '', base = '/root' } = $props();
  const nested = getContext(OPEN_AGENT);
  const refs = $derived(agentsOfTurn(turn, base));
  const roster = $derived(rosterOf(sid));
  const list = $derived(bindAgents(refs, roster.index));
  const counts = $derived(tally(list));
  const key = $derived('cx-' + sid + '-' + (turn.id || turn.key));
  let series = $state([]);
  let last = 0;
  $effect(() => {
    const at = roster.at;
    if (!codexPrefs.tokenSpeed || !at || at === last) return;
    const value = measuredRate(list);
    last = at;
    series = value === null ? [] : [...untrack(() => series).slice(-12), value];
  });
  const rate = $derived(codexPrefs.tokenSpeed && series.length ? { tps: series.at(-1), series: series.slice(0, -1) } : null);
  const tool = $derived(asWorkflow(list, key, rate));
  const filters = $derived(['running', 'waiting', 'error', 'stopped', 'unknown'].filter(s => counts[s]));
  function show(filter = '') {
    const scope = { sid, key, turnId: turn.id, turnKey: turn.key, refs, filter, base };
    if (nested) pushCodexAgent(scope);
    else openCodexAgents('', scope);
  }
</script>

{#if list.length}
  <div class="cx-workflow summary">
    <WorkflowCard {tool} codex onOpen={() => show()} />
    {#if filters.length}
      <div class="quick">
        {#each filters as state}
          <button type="button" class:bad={state === 'error'} onclick={() => show(state)}>
            <i class={state}></i>{statusLabel(state)} {counts[state]}
          </button>
        {/each}
        <AgentAction {sid} {list} agent={list.length === 1 ? list[0] : null}/>
      </div>
    {/if}
  </div>
{/if}

<style>
  .summary { width: 318px; max-width: 100%; align-self: flex-start; }
  .quick { display: flex; align-items:center; justify-content: space-between; flex-wrap: wrap; padding: 0 4px; }
  .quick button { display: flex; align-items: center; gap: 6px; padding-inline: 7px; min-height: 34px; font-size: 13px; border-radius: 7px; color: var(--fg2); font-variant-numeric: tabular-nums; }
  i { width: 6px; height: 6px; box-sizing: border-box; border-radius: 2px; background: var(--fg); }
  i:not(.running, .error) { background: none; border: 1px solid var(--fg3); }
  i.error { background: var(--del); }
  .quick button.bad { color: var(--del); }
  @media (hover:hover) { .quick button:hover { background: var(--fill1); } }
  @media (pointer:coarse), (max-width:640px) { .quick button { min-height: 42px; } }
</style>
