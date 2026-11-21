'use strict';
// 这台电脑登记成设备时「归哪个账号」——跟网页此刻用的账号走，不只看 cookie。
//
// 网页认人靠它本地存的登录令牌（Bearer，服务端也是 Bearer 先于 cookie）；本机多账号快捷切换后，浏览器 cookie
// 可能还是另一个号的（比如管理员凭据是主令牌时 /api/auth/adopt 对不齐 cookie）。主进程以前只拿 cookie 问「我是谁」，
// 两边一岔开，电脑就登记到另一个号名下，当前账号的会话设备菜单里看不到它，开机重连还按 cookie 一直错下去。
// 现在网页登录 / 切换 / 启动时把它当前的令牌报给主进程（device.refresh / device.sync），主进程按它认人；
// 令牌只放内存、按服务器 origin 分，不落盘。

/** 网页报来的登录令牌（按 origin）。token 为 '' = 网页报过、但它只靠 cookie（同源老登录 / 本机服务端种的 cookie）。 */
function createPageAuth() {
  let cur = null;   // { origin, token }
  return {
    note(origin, raw) {
      if (!origin) return;
      const token = typeof raw === 'string' ? raw.trim() : '';
      // 令牌就是一段不含空白的短串；不像的当没带（照旧看 cookie），不让网页塞进奇怪的请求头
      cur = { origin, token: token && token.length <= 512 && !/[\s\u0000-\u001f]/.test(token) ? token : '' };
    },
    reported: (origin) => Boolean(cur && origin && cur.origin === origin),
    tokenFor: (origin) => (cur && origin && cur.origin === origin ? cur.token : ''),
    /** 这张令牌不认了（401：退出 / 过期 / 吊销）：忘掉，之后回落 cookie */
    drop(origin, token) { if (cur && cur.origin === origin && cur.token === token) cur = { origin, token: '' }; },
  };
}

/**
 * 已有登记时要不要换主人。
 *   keep     归属没变（或不该换）：接着用现有令牌连；
 *   register 重新登记到 me.owner 名下；
 *   defer    只有 cookie 说换了人、网页还没报过它的账号：cookie 可能是另一个号的残留，先照旧连着，
 *            等一会儿网页报上来再定；等不到（老服务端的网页不报）再按 cookie 换（cookieSwitch）。
 * me.via：'page' = 按网页报来的身份认的（含网页报过「只靠 cookie」）；'cookie' = 网页还没报过，只能看 cookie。
 */
function decideRegistration({ have, me, force = false, fromPage = false, cookieSwitch = false }) {
  if (!have || force) return 'register';
  if (have.owner === me.owner) return 'keep';
  if (me.via === 'cookie' && !fromPage && !cookieSwitch) return 'defer';
  return 'register';
}

module.exports = { createPageAuth, decideRegistration };
