'use strict';

// 桌面壳的界面语言：简体中文（默认）/ English。与网页端 web/src/lib/i18n.js 同一套约定。
//
// ── 主进程怎么用 ────────────────────────────────────────────────────────────────
//   const { t } = require('./i18n.cjs');
//   t('退出')                          中文原样返回；英文查 i18n-en.cjs 里的同名键（中文原文就是键）
//   t('配对码 {code}（已复制）', { code })   {名字} 占位，两边同名；英文值可写 { one, other } 按 n / count 取单复数
//   tc('语境', '中文')                 同一句中文要不同英文时，字典键写 '语境::中文'
//   键必须是字面量（拼接的句子改成一整句带占位符）；日志（log()）不翻。
//   纯逻辑模块（agent-watch / shortcuts / server-process …）同样直接 require 本文件：
//   不依赖 electron，单测里默认中文，与改造前逐字一致。
//
// ── 语言从哪来、存在哪 ──────────────────────────────────────────────────────────
//   · 持久化：壳自己的 client.json（CONFIG_PATH，与通知开关/快捷键同一处）的 ui.lang = 'zh' | 'en'；
//     没有这个字段 = 从没选过 = 中文。主进程启动时读一次（main.cjs 的 savedUiLang()）。
//   · 网页端（bridge 主页、Quick Ask）每次启动与用户切换时都会调 window.BridgeDesktop.setLang(lang)；
//     主进程据此改语言、写 client.json（值变了才写）、立即重建托盘菜单，并向所有窗口广播 'i18n:lang'。
//     其余文案（通知、对话框、横幅、窗口标题…）下次出现时即为新语言。
//   · 反向同步：网页端的偏好存在它自己的 localStorage['bridge-lang']。若那里还是空的（例如刚在设置
//     向导里选了 English、主页第一次打开），preload 会先把壳里存过的语言写进去再让网页启动，
//     避免网页按默认中文启动后又把壳改回中文。网页已有偏好时绝不覆盖。
//
// ── 壳自带的本地页面（boot.html / connect.html / server-setup.html / console.html） ─────────
//   这些页面由主进程 loadFile 打开，都挂着 preload.cjs，所以都有 window.BridgeDesktop。
//   · 读当前语言（同步）：  BridgeDesktop.i18n.lang()             → 'zh' | 'en'   ← 以它为准
//     另外 loadFile 时会带上 ?lang=zh|en（打开那一刻的语言）：只作兜底，给没有 BridgeDesktop 的
//     静态预览（build/serve-desktop.mjs，手动加 ?lang=en 看英文）用；页面自己 reload 后它可能过期。
//     推荐写法：
//       const LANG = window.BridgeDesktop?.i18n?.lang?.()
//         || (new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'zh');
//   · 改语言并持久化：      await BridgeDesktop.setLang('en')     （= BridgeDesktop.i18n.set('en')）
//     → 回 { ok, lang }；主进程写 client.json、重建托盘、广播给所有窗口（包括发起的这一页）。
//   · 听语言变化：          const off = BridgeDesktop.i18n.onChange(({ lang }) => …)
//     别处（网页设置页、别的窗口）改了语言时触发。页面自己决定就地重渲染还是 location.reload()
//     （设置向导里有用户已填的内容，别无脑 reload）。
//   · 页面文案字典由页面自己带（preload 是沙箱，拿不到本文件）；主进程发给页面的现成文案
//     （runtime:state 的 message、控制台的 prompts / 日志标签 / 错误）已经按当前语言翻好，直接显示即可。

const EN = require('./i18n-en.cjs');

let current = 'zh';

/** 'zh' | 'en'；其它值回 ''（调用方据此区分「没设置」与「设成了中文」） */
function normalizeLang(value) {
  return value === 'en' || value === 'zh' ? value : '';
}

/** 设当前语言；非法值按中文。返回是否真的变了。 */
function setLang(value) {
  const next = normalizeLang(value) || 'zh';
  const changed = next !== current;
  current = next;
  return changed;
}

const getLang = () => current;
const isEn = () => current === 'en';
/** 给 Intl / toLocaleString 用的 BCP 47 标签 */
const locale = () => (current === 'en' ? 'en-US' : 'zh-CN');

function fill(s, p) {
  if (!p) return s;
  return String(s).replace(/\{(\w+)\}/g, (m, k) => (p[k] === undefined || p[k] === null ? m : String(p[k])));
}

function pick(v, p) {
  if (typeof v === 'string') return v;
  const n = Number(p?.n ?? p?.count);
  return (n === 1 ? v.one : v.other) ?? v.other ?? v.one ?? '';
}

function t(zh, p) {
  if (current === 'en' && typeof zh === 'string') {
    const v = EN[zh];
    if (v !== undefined) return fill(pick(v, p), p);
  }
  return fill(zh, p);
}

function tc(ctx, zh, p) {
  if (current === 'en') {
    const v = EN[ctx + '::' + zh];
    if (v !== undefined) return fill(pick(v, p), p);
  }
  return t(zh, p);
}

module.exports = Object.freeze({ t, tc, setLang, getLang, isEn, locale, normalizeLang, EN });
