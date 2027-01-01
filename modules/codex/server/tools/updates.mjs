// Codex 的动态工具只在 thread/start 收。老线程仍可通过原有的 bridge.call 调用差异里的工具；
// 目标和参数表只取这一轮按身份生成的目录，不能把模型写的名字直接当成通过审批的工具。
import { isDeepStrictEqual } from 'node:util';

const DESCRIBE = 'codex.tools.describe';
const CALL = 'codex.tools.call';
const turns = new WeakMap();
const pending = new WeakMap();

export const isHubNamespace = (ns) => typeof ns === 'string' && /^bridge(?:_[A-Za-z0-9_-]{1,40})?$/.test(ns);

function catalog(specs) {
  const byName = new Map();
  for (const ns of specs || []) {
    if (ns?.type !== 'namespace' || !isHubNamespace(ns.name) || !Array.isArray(ns.tools)) continue;
    for (const t of ns.tools) {
      if (!t?.name) continue;
      // 落盘时会补上 outputSchema:null，JSON 对象键顺序也可能变化。
      byName.set(ns.name + '.' + t.name, {
        namespace: ns.name, tool: t.name, description: t.description,
        inputSchema: t.inputSchema, outputSchema: t.outputSchema ?? null,
      });
    }
  }
  return byName;
}

export function compareTools(previous, current) {
  const old = catalog(previous), next = catalog(current), changes = new Map();
  let added = 0, updated = 0, removed = 0;
  for (const [key, spec] of next) {
    if (!old.has(key)) added++;
    else if (!isDeepStrictEqual(old.get(key), spec)) updated++;
    else continue;
    changes.set(key, spec);
  }
  for (const key of old.keys()) if (!next.has(key)) removed++;
  const route = old.get('bridge.call')?.inputSchema?.properties;
  const canCall = !!(route?.op && route?.args && next.has('bridge.call'));
  return { changed: !!(added + updated + removed), added, updated, removed, changes, canCall };
}

/** 只附名称，完整参数按需读取，避免在旧线程每轮重复整份目录。 */
export function withToolUpdates(context, gen, delta) {
  if (!gen) return context;
  turns.delete(gen);
  if (!delta?.canCall || !delta.changes.size) return context;
  turns.set(gen, delta.changes);
  if (gen.promptOff?.has('bridge')) return context;
  const names = [...delta.changes.keys()].join('、');
  const value = '本会话有新版 bridge 工具（含新参数）' + names + '。这些工具的原生定义可能已过时。'
    + '先用 bridge.call({op:"' + DESCRIBE + '",args:{name:"命名空间.工具"}}) 查最新定义，'
    + '再用 bridge.call({op:"' + CALL + '",args:{name:"命名空间.工具",input:{...}}}) 调用。其他工具照常使用。';
  return { ...context, 'bridge.toolUpdates': { kind: 'application', value } };
}

const wrapped = (item) => item.namespace === 'bridge' && item.tool === 'call';
const object = (v) => v && typeof v === 'object' && !Array.isArray(v);

// 原生排队、目标续跑等线程由 bridge 在 turn/started 后认领，不能事先给这一轮装目录。
export function needsUpdates(gen, params) {
  return !turns.has(gen) && wrapped(params) && [DESCRIBE, CALL].includes(params.arguments?.op);
}

export async function restoreUpdates(gen, load) {
  if (!pending.has(gen)) pending.set(gen, load().finally(() => pending.delete(gen)));
  const delta = await pending.get(gen);
  if (delta?.canCall) turns.set(gen, delta.changes);
}

/** 仅用于显示、记忆排除和历史记录。执行目标只能由 resolveUpdate 从本轮目录解析。 */
export function displayToolCall(item) {
  if (!wrapped(item) || item.arguments?.op !== CALL) return item;
  const { name, input } = item.arguments.args || {};
  if (typeof name !== 'string' || !object(input)) return item;
  const [namespace, tool, extra] = name.split('.');
  if (!isHubNamespace(namespace) || !tool || extra !== undefined) return item;
  return { ...item, namespace, tool, arguments: input };
}

export function resolveUpdate(gen, params) {
  if (!wrapped(params)) return null;
  const { op, args } = params.arguments || {};
  if (op !== DESCRIBE && op !== CALL) return null;
  const spec = turns.get(gen)?.get(args?.name);
  if (!spec) return { error: '当前会话的更新清单中没有此工具。' };
  if (op === DESCRIBE) return { ...spec, describe: true };
  if (!object(args.input)) return { error: '请在 input 对象中填写工具参数。' };
  return { namespace: spec.namespace, tool: spec.tool, arguments: args.input };
}
