// 官方订阅用与进程相同的出站代理，探测不附带登录凭据。自定义地址可能只在本地可达，不用官方站点决定它能否重试。
import { freshDispatcher } from '@bridge/core/runtime/net-proxy.mjs';
import { getAccount } from '../pool/accounts.mjs';
import { isChatgpt } from '../pool/lend.mjs';

let probe;
async function connected() {
  const dispatcher = freshDispatcher();
  try {
    const r = await fetch('https://chatgpt.com/backend-api/codex/responses', {
      method: 'HEAD', signal: AbortSignal.timeout(8000), redirect: 'manual', ...(dispatcher ? { dispatcher } : {}),
    });
    // 未授权、请求方法不支持也都表示对端有响应。反代无上游和代理要求认证继续等。
    return r.status < 500 && r.status !== 407;
  } catch { return false; }
  finally { dispatcher?.destroy().catch(() => {}); }
}

export function networkReady(id, seat) {
  if (!(seat ? seat.chatgpt : isChatgpt(getAccount(id)))) return true;
  return probe ||= connected().finally(() => { probe = null; });
}
