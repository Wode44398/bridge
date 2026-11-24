// 起 / 载一个线程要带的参数：发消息与会话操作（压缩、排队、分叉…）用同一份。
// 会话操作以前不带参数地 thread/resume，之后发消息那次带参数的 resume 会被 Codex 当成重新加入、参数全丢
// （扩展中心连接器、老会话的浏览器 / 电脑工具、沙箱档都没生效）。

import * as tools from '../../tools/index.mjs';
import * as approvals from '../../approvals/index.mjs';
import { effectiveSettings } from '../../settings.mjs';

/** tools.threadTooling 的结果，config 里并进审批桥要的特性开关（线程级 features 是认的，不写各号 home 的配置）。 */
export async function threadSetup(ctx, { cwd, server, tooling = null, resume = false }) {
  const t = await tools.threadTooling(ctx, { cwd, server, tooling, resume });
  const cfg = t.params.config || {};
  t.params.config = { ...cfg, features: { ...(cfg.features || {}), ...approvals.homeFeatures() } };
  return t;
}

/** 会话操作载线程时用的档位：上一轮实际用的，没有就用设置里这个身份的默认档（都夹到身份允许的范围）。 */
export function threadPolicy(ctx, meta = {}) {
  const eff = effectiveSettings(ctx);
  return approvals.resolvePolicy(ctx, { approval: meta.approvalPolicy || eff.approvalPolicy, sandbox: meta.sandbox || eff.sandbox });
}
