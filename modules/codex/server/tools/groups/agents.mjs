// 工具定义随线程冻结。权限、模型和速度在每次执行时重新核对。
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { boxed } from '@bridge/core/runtime/member-box.mjs';

const options = {
  task_name: z.string().max(80).optional().describe('Short name; {i} expands to the 1-based task number'),
  model: z.string().max(200).optional().describe('Account model ID or permitted Model Hub ID'),
  tier: z.enum(['top','hard','normal','light']).optional().describe('Use the user’s difficulty policy for unspecified settings'),
  reasoning_effort: z.enum(['minimal','low','medium','high','xhigh','max','persistent']).optional(),
  speed: z.enum(['standard','fast','ultrafast']).optional().describe('Only request acceleration when instructed by the user or dispatch policy'),
  ultra: z.boolean().optional().describe('Allow one level of parallel helpers within the same slot budget'),
};
const continuation = z.string().max(80).optional().describe('Resume an independent worker from this conversation');
const result = r => ({ content: [{ type: 'text', text: r.text }], isError: !!r.isError });

export const AGENTS_GROUP = Object.freeze({
  key: 'agents',
  description: '独立子智能体：单项、批量派发与结果收取，支持按任务指定模型、推理强度、速度和 Ultra。',
  available: ctx => ctx?.kind === 'admin' && !boxed(ctx),
  verbatim: true,
  timeoutMs: 24 * 3600_000,
  build: ({ ctx, getGen, callId, turnOver }) => createSdkMcpServer({
    name: 'codex-agents', version: '1.1.0',
    tools: [
      tool('run_agent', 'Run or resume one independent worker. Only message is visible to it. Returns its final answer. Prefer run_batch for multiple tasks.', {
        ...options, message: z.string().min(1), agent_id: continuation,
      }, async (args, extra) => {
        const { runExtAgent } = await import('../../ext-agents/run.mjs');
        return result(await runExtAgent(ctx, getGen(), args, { callId, signals: [turnOver, extra?.signal] }));
      }),
      tool('run_batch', 'Dispatch independent work in ONE call. Use count with a shared message template, OR tasks with per-task differences. Each worker only sees message and its own instructions. Blocks for ordered results unless background=true. Do not mix with native spawns concurrently.', {
        ...options,
        message: z.string().optional().describe('Common instructions and context. Use {i} and {count} for the index and batch size.'),
        count: z.number().int().min(1).max(256).optional(),
        tasks: z.array(z.object({ ...options, message: z.string().optional(), agent_id: continuation })).min(1).max(256).optional(),
        background: z.boolean().optional().describe('Return a batch_id immediately. Use wait_batch before ending the current turn.'),
      }, async (args, extra) => {
        const { runBatch } = await import('../../ext-agents/batch.mjs');
        return result(await runBatch(ctx, getGen(), args, { callId, turnOver, signal: extra?.signal }));
      }),
      tool('wait_batch', 'Collect a background batch started in this turn. Omit timeout_ms to wait for completion.', {
        batch_id: z.string().min(1).max(80), timeout_ms: z.number().int().min(0).max(3600000).optional(),
      }, async (args, extra) => {
        const { waitBatch } = await import('../../ext-agents/batch.mjs');
        return result(await waitBatch(getGen(), args, extra?.signal));
      }),
    ],
  }),
});
