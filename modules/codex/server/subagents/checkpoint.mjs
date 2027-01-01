// 子线程不接受 app-server 的直接输入。父线程通过 followup_task（模型中心通过 run_agent）
// 在原线程上继续。冷启动后 list_agents 只列活跃线程，仍可按 UUID 找回已中断的那一个。
import { THREAD_RE } from '../pool/homes.mjs';

const BATCH_SIZE = 64; // 与工作流卡片一致，按原始序号分批，不能按筛选后的列表重新编号
const MAX_ROWS = 25600;
const retry = (status) => status === 'stopped' || status === 'error';
const refuse = (status, message, code) => { throw Object.assign(new Error(message), { status, code }); };
const changed = () => refuse(409, '工作流状态已更改，请刷新后重试', 'workflow-changed');
const wrongAccount = () => refuse(409, '请将主对话切换回原 Codex 账号后继续工作流', 'workflow-account');

// 会话迁移只搬主线程，原生子线程仍留在原账号。跨账号发出同一个 UUID 会找不到任务。
export function requireWorkflowAccount(expected, current, next = current) {
  if (expected && (expected !== current || expected !== next)) wrongAccount();
}

export function selection(agents) {
  if (!Array.isArray(agents) || !agents.length || agents.length > MAX_ROWS) refuse(400, '工作流任务列表无效');
  const ids = new Set(), positions = new Set(), targets = new Set();
  const rows = agents.map((item, index) => {
    const { id, status, turnId = '', no = index + 1 } = item || {};
    if (typeof id !== 'string' || !THREAD_RE.test(id) || ids.has(id)
      || !Number.isSafeInteger(no) || no < 1 || no > MAX_ROWS || positions.has(no)) refuse(400, '工作流任务编号无效');
    ids.add(id);
    positions.add(no);
    if (retry(status)) targets.add(id);
    return { id, no, status, turnId };
  });
  if (!targets.size) changed();
  return { rows: rows.sort((a, b) => a.no - b.no), targets };
}

// 不把任务正文、命令输出、父线程的原始请求或用户可编辑的名称拼进恢复指令。
// 客户端只声明希望续跑的任务。即使确认期间另一项刚好失败，也不把它加进来。
export function checkpoint({ rows, targets }, agents, external) {
  const byId = new Map(agents.map(a => [a.id, a]));
  const batches = new Map();
  const resumed = [];
  for (const { id, no, status, turnId } of rows) {
    const a = byId.get(id);
    if (!a) refuse(404, '没有这个子智能体');
    const n = Math.ceil(no / BATCH_SIZE);
    if (!batches.has(n)) batches.set(n, { keep: [], resume: [] });
    const batch = batches.get(n);
    if (targets.has(id)) {
      if (a.resumeBlocked === 'other-account') wrongAccount();
      if (!a.canResume || status !== a.status || turnId !== a.turnId) changed();
      resumed.push(id);
      batch.resume.push(`#${no} ${a.managed ? '独立子任务' : external.has(id) ? '模型中心' : '原生'} ${id}`);
    } else if (a.status === 'done') batch.keep.push(no);
  }
  const context = [
    '本轮工作流断点。仅继续下列明确标为「续跑」的子任务，沿用各自的历史和已有成果。保留已完成结果，跳过运行中、等待中和未选中的任务。请勿重发原始请求、重复执行已完成步骤或重新创建子智能体。',
    '按批次顺序操作，遵守当前并发和权限限制。消息只需要求检查已有进度并从中断处继续原任务。不可撤销操作先核实执行结果，结果不明时请用户确认。',
    '发起前如发现目标已完成或正在运行，跳过该项。等待并汇总结果，无法找回原线程时说明原因。此清单只适用于本次续跑。',
  ];
  const native = resumed.some(id => !external.has(id));
  if (native) context.push('原生使用 collaboration.followup_task，target 填原线程 UUID。冷启动后即使 list_agents 未列出也可用 UUID 继续。');
  if (resumed.some(id => external.has(id))) {
    context.push('模型中心和独立子任务使用 bridge_agents.run_agent，agent_id 填原线程 UUID。若仅在工具更新清单中可用，请先通过 bridge.call 的 codex.tools.describe 查询定义，再使用 codex.tools.call 传入相同参数。');
  }
  let count = 0;
  for (const [n, { keep, resume }] of batches) {
    if (keep.length) context.push(`第 ${n} 批已完成，保留序号 ${keep.join('、')}`);
    if (resume.length) {
      count++;
      context.push(`第 ${n} 批续跑`, ...resume);
    }
  }
  return {
    native,
    message: `从工作流断点继续 ${count} 个批次中的 ${resumed.length} 项未完成任务，保留已完成的结果。`,
    context: { 'bridge.workflow': { kind: 'application', value: context.join('\n') } },
    result: { ok: true, mode: 'parent', resumed, skipped: rows.length - resumed.length },
  };
}
