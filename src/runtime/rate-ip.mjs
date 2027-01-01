// 真实来源 IP：cloudflared 隧道后 remoteAddress 恒为 127.0.0.1，优先取 CF/代理头。
export function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '').trim();
}
// 登录、配对和连接器共用原扫码兑换的代理信任范围，保留本机隧道和 Docker 侧车。
// 设备通道只信任回环上的代理，仍用它自己的窄规则。
const TRUST_PROXY_FROM = /^(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$|^f[cd][0-9a-f]{2}:/i;
export function rateIp(req) {
  const sock = String(req.socket?.remoteAddress || '').trim();
  return TRUST_PROXY_FROM.test(sock) ? (clientIp(req) || sock) : sock;
}
