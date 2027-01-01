// 自动恢复会消耗当前身份的额度，成员的选择不能跟随主机或号池账号。
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { writeJson } from '@bridge/core/jsonfile.mjs';

const KEYS = ['autoResumeOnRestart', 'autoResumeOnNetwork', 'autoContinueOnLimit'];
const fileOf = ctx => path.join(ctx.dataDir, 'codex-reliability.json');
const eligible = ctx => !!ctx?.dataDir && ['admin', 'user'].includes(ctx.kind);

export function reliabilitySettings(ctx) {
  let defaults = eligible(ctx) && ctx.kind === 'admin';
  let saved;
  if (eligible(ctx)) {
    try { saved = JSON.parse(readFileSync(fileOf(ctx), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') defaults = false; }
  }
  return Object.fromEntries(KEYS.map(key => [key, typeof saved?.[key] === 'boolean' ? saved[key] : defaults]));
}

export function saveReliability(ctx, patch) {
  if (!eligible(ctx)) throw Object.assign(new Error('当前身份无法修改自动恢复设置'), { status: 403 });
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
      Object.entries(patch).some(([k, value]) => !KEYS.includes(k) || typeof value !== 'boolean')) {
    throw Object.assign(new Error('自动恢复设置无效'), { status: 400 });
  }
  const next = { ...reliabilitySettings(ctx), ...patch };
  if (!writeJson(fileOf(ctx), next, 2)) throw Object.assign(new Error('无法保存自动恢复设置'), { status: 500 });
  return next;
}
