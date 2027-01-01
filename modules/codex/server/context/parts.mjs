import { roughTokens } from '@bridge/core/runtime/prompt-presets/context.mjs';
export const dynamicToolTokens = tools => tools?.length ? roughTokens(JSON.stringify(tools)) : 0;

// 预览的 sections 是开关目录，会重复 segs 里的内容。这里只数真正装进提示的段，
// 工具定义另计（含代码模式的 additional_tools），不把延迟载入工具的完整 schema 再加一遍。
export function previewParts({ segs = [], toolTokens = 0 }) {
  const out = { tools: toolTokens, skills: 0, memory: 0, instructions: 0 };
  for (const { id, kind, tokens } of segs) {
    if (id === 'cxTools') out.tools += tokens;
    else if (id === 'cxSkills' || id === 'extensions') out.skills += tokens;
    else if (kind === 'mem' || id === 'memory') out.memory += tokens;
    else out.instructions += tokens;
  }
  return out;
}

// 同一个来源在下一轮替换上一轮。预览只看得到冻结的共用记忆，看不到按轮召回的这两片。
export function recallTokens(additionalContext) {
  return roughTokens(additionalContext?.['bridge.memory']?.value)
    + roughTokens(additionalContext?.['bridge.codexMemories']?.value);
}

// 有些会话不提供提示词预览（例如成员）。只回这一轮已知的数字，不能把原文、路径或工具参数放进用量事件。
export function threadParts(thread, frozen) {
  if (!thread?.params) return null;
  const { baseInstructions, developerInstructions, dynamicTools } = thread.params;
  const disabled = new Set(thread.preset?.off || []);
  const segs = (thread.blocks || []).flat().filter(([id]) => !disabled.has(id))
    .map(([id, text]) => ({ id, tokens: roughTokens(text) }));
  const out = previewParts({ segs, toolTokens: frozen ?? thread.frozenToolTokens ?? dynamicToolTokens(dynamicTools) });
  out.instructions = roughTokens(baseInstructions) + Math.max(0, roughTokens(developerInstructions) - out.memory - out.skills);
  return out;
}
