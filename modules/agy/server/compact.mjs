// 自动压缩线：Antigravity 在哪压缩由模型目录里每个型号的 checkpointer 实验项决定（max_token_limit）。
// 目录经过 bridge 的上游代理（pool/upstream.mjs），所以两件事都在这里做：
//   · 记下官方给的线（界面上的「共多少」，context-limits.mjs）；
//   · 用户在用量弹层里拖过滑块，就把线按比例往前提。官方那条线是默认值，也是最大值。
// agy 每开一个会话进程现取一次目录：新会话立刻按新线走；已挂着的会话下一轮重新挂载（acp/client.mjs noteCatalogChanged）。
import path from 'node:path';
import { lowestCompactAt } from '@bridge/core/runtime/ctx-usage.mjs';
import { DATA_ROOT } from '@bridge/core/runtime/paths.mjs';
import { DEFAULT_CHECKPOINT_VARIANT, hasCheckpointVariants, noteOfficialLimits, parseAvailableModelLimits } from './context-limits.mjs';
import { loadAgySettings } from './settings.mjs';

const CP = 'CASCADE_USE_EXPERIMENT_CHECKPOINTER';

let hostFrac = () => loadAgySettings(path.join(DATA_ROOT, 'agy')).compactFrac;

/** 要交给 agy 的目录（JSON 文本，已加上外接模型）→ 按压缩点改过的；不用改、认不得的形状原样返回。 */
export function applyCompactLimits(text, scope = 'host') {
  let j;
  try { j = JSON.parse(text); } catch { return text; }
  const limits = parseAvailableModelLimits(j, { checkpointVariant: hasCheckpointVariants(j) ? DEFAULT_CHECKPOINT_VARIANT : '' });
  if (!Object.keys(limits).length) return text;
  noteOfficialLimits(scope, limits);
  const frac = scope === 'host' ? hostFrac() : null;   // 成员共用一份目录，滑块只给主机账号
  if (!frac) return text;
  let touched = false;
  for (const m of Object.values(j.models)) {
    const ex = m?.modelExperiments?.experiments;
    for (const k of Object.keys(ex || {})) {
      if (k !== CP && !k.startsWith(CP + '/')) continue;
      try {
        const c = JSON.parse(ex[k].stringValue), line = Number(c.max_token_limit);
        if (c.enabled === false || !(line > 0)) continue;
        const next = Math.max(lowestCompactAt(line), Math.round(line * frac));
        c.max_token_limit = String(next);
        // 压缩后至少留多少：官方配比约是线的两成，线提前了它也不能比线还大
        if (Number(c.token_threshold) > Math.floor(next * 0.2)) c.token_threshold = String(Math.floor(next * 0.2));
        ex[k] = { ...ex[k], stringValue: JSON.stringify(c) };
        touched = true;
      } catch {}
    }
  }
  return touched ? JSON.stringify(j) : text;
}

export function _setCompactFracForTest(frac) { hostFrac = () => frac ?? null; }
