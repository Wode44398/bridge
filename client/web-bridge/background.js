// Web Bridge —— 后台 service worker（MV3）
//
// 拨本机 bridge 桌面客户端开的回环端口 ws://127.0.0.1:<PORTS>/web-bridge，把客户端转来的 CDP 命令经 chrome.debugger
// 交给标签页，事件原样回传。客户端那边把这条链路当成一个 Chromium 调试端点用（bridge 源码 src/runtime/web-bridge.mjs
// 与 cdp.mjs 的 attachWebBridge）。bridge 里的 Claude / Codex / dimensio 全都经这一条链路操作你的浏览器。
//
// 授权 = 标签组：
//   · 每个 agent 会话一个组（「Claude · 会话标题」）：它自己开的标签进这个组；你把标签拖进某个会话的组 = 交给那个会话；
//   · 「Web Bridge」组 = 你分享给所有会话的标签（弹窗里「分享这个标签」），哪个会话要用得先接手；
//   · 拖出组 / 关掉 = 收回。不在这些组里的标签，agent 看不见也碰不到。
// 一个标签同一时刻只让一个会话附着（租约）：别的会话来抢会被拒，并告诉它是谁在用。
// 状态显示：组标题与颜色（操作中变红）、页面上的氛围灯 + 指针 + 停止按钮（overlay.js）、工具栏徽标与弹窗。

const PORTS = [47821, 47822, 47823]; // 同 src/runtime/web-bridge.mjs WEB_BRIDGE_PORTS
const LINK_PATH = "/web-bridge";
const SHARED_TITLE = "Web Bridge";
const VERSION = chrome.runtime.getManifest().version;
const AGENT_COLOR = { claude: "blue", codex: "green", dimensio: "purple" };

const st = {
  ws: null,
  linked: false, // 收到客户端的 hello 才算
  enabled: true,
  port: 0,
  client: "",
  lastError: "",
  retry: 0,
  retryTimer: 0,
  connecting: false,
  id: "", // 这个浏览器配置的实例 id（首次启动生成，存 storage.local）
  name: "", // 用户起的名字
  email: "",
  sharedGroup: -1,
  groups: new Map(), // 组 id → { owner, by, agent, title }
  created: new Set(), // agent 自己开的标签（只有这些 close 时会被关掉）
  holders: new Map(), // 标签 id → 附着着它的频道
  chans: new Map(), // 频道 → { type: "b" | "p", owner, tab? }
  discover: new Set(), // 开着 Target 发现的 browser 频道
  owners: new Map(), // 会话 → { by, agent, title }
  acting: new Set(), // 正在操作的会话
  tabGroup: new Map(), // 标签 id → 最近一次看到的组 id
  ready: null,
};

// ── 启动 / 持久化 ─────────────────────────────────────────────────────────────

st.ready = (async () => {
  const local = await chrome.storage.local.get({ enabled: true, id: "", name: "" });
  st.enabled = local.enabled !== false;
  st.id = local.id || crypto.randomUUID().replace(/-/g, "");
  if (!local.id) await chrome.storage.local.set({ id: st.id });
  st.name = String(local.name || "");
  const sess = await chrome.storage.session.get({ sharedGroup: -1, groups: [], created: [] });
  st.sharedGroup = await validGroup(Number(sess.sharedGroup));
  for (const [gid, meta] of sess.groups || []) if ((await validGroup(Number(gid))) >= 0) st.groups.set(Number(gid), meta);
  for (const id of sess.created || []) st.created.add(Number(id));
  for (const t of await chrome.tabs.query({})) st.tabGroup.set(t.id, t.groupId);
  st.email = await profileEmail();
  chrome.alarms.create("wb-keepalive", { periodInMinutes: 0.5 });
  paint();
  void connect();
})();

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "wb-keepalive") void st.ready.then(connect);
});

async function persist() {
  await chrome.storage.session.set({ sharedGroup: st.sharedGroup, groups: [...st.groups], created: [...st.created] });
}

async function validGroup(id) {
  if (!(id >= 0)) return -1;
  try {
    await chrome.tabGroups.get(id);
    return id;
  } catch {
    return -1;
  }
}

async function profileEmail() {
  try {
    const u = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" });
    return String(u?.email || "");
  } catch {
    return "";
  }
}

// 自己装在哪种浏览器里：同一台电脑上 Edge、Chrome（以及同一浏览器的不同用户配置）可以各装一份，客户端按实例 id 区分
function browserKind() {
  const brands = navigator.userAgentData?.brands || [];
  if (brands.some((b) => /Edge/i.test(b.brand)) || /Edg\//.test(navigator.userAgent)) return "edge";
  if (brands.some((b) => /Google Chrome/i.test(b.brand))) return "chrome";
  if (brands.some((b) => /Brave/i.test(b.brand))) return "brave";
  return "chromium";
}

function uaSummary() {
  const brands = navigator.userAgentData?.brands || [];
  const kind = browserKind();
  const name = { edge: "Edge", chrome: "Chrome", brave: "Brave", chromium: "Chromium" }[kind];
  const re = { edge: /Edge/i, chrome: /Google Chrome/i, brave: /Brave/i, chromium: /Chromium/i }[kind];
  const b = brands.find((x) => re.test(x.brand));
  if (b) return `${name} ${b.version}`;
  const m = navigator.userAgent.match(kind === "edge" ? /Edg\/(\d+)/ : /Chrome\/(\d+)/);
  return m ? `${name} ${m[1]}` : name;
}

// ── 与客户端的连接 ────────────────────────────────────────────────────────────

// 按顺序探 PORTS：先用普通 HTTP 问一声（找不到时不会在控制台刷一串 WebSocket 连接失败），是 bridge 再升级。
async function findPort() {
  for (const port of st.port ? [st.port, ...PORTS.filter((p) => p !== st.port)] : PORTS) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${LINK_PATH}`, { signal: AbortSignal.timeout(1500), cache: "no-store" });
      const j = await r.json().catch(() => null);
      if (j?.app === "bridge-web-bridge") return port;
    } catch {
      /* 没在听 */
    }
  }
  return 0;
}

async function connect() {
  if (!st.enabled || st.connecting) return;
  if (st.ws && (st.ws.readyState === WebSocket.CONNECTING || st.ws.readyState === WebSocket.OPEN)) return;
  clearTimeout(st.retryTimer);
  st.connecting = true;
  let port = 0;
  try {
    port = await findPort();
  } finally {
    st.connecting = false;
  }
  if (!port) {
    st.lastError = "找不到本机的 bridge 桌面客户端——它没在运行，或版本太旧（要支持 Web Bridge 的版本）";
    notifyPopup();
    scheduleReconnect();
    return;
  }
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${port}${LINK_PATH}?id=${encodeURIComponent(st.id)}&kind=${browserKind()}`);
  } catch (e) {
    st.lastError = `连接失败：${e.message}`;
    scheduleReconnect();
    return;
  }
  st.ws = sock;
  st.port = port;
  sock.onopen = () => {
    if (st.ws !== sock) return;
    send({ t: "hello", protocol: 1, id: st.id, kind: browserKind(), browser: uaSummary(), version: VERSION, email: st.email, name: st.name });
  };
  sock.onmessage = (ev) => {
    if (st.ws !== sock) return;
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    void onMessage(m);
  };
  sock.onclose = () => {
    if (st.ws !== sock) return;
    st.ws = null;
    const was = st.linked;
    st.linked = false;
    st.acting.clear();
    st.chans.clear();
    st.discover.clear();
    st.lastError = was ? "与 bridge 客户端的连接断开了，正在重连" : "连不上 bridge 客户端";
    void detachAll("客户端断开");
    paint();
    scheduleReconnect();
  };
  sock.onerror = () => {};
}

function scheduleReconnect() {
  if (!st.enabled) return;
  clearTimeout(st.retryTimer);
  const wait = Math.min(15000, 1000 * 2 ** st.retry);
  st.retry = Math.min(st.retry + 1, 4);
  st.retryTimer = setTimeout(() => void connect(), wait);
}

function send(obj) {
  if (st.ws?.readyState === WebSocket.OPEN) st.ws.send(JSON.stringify(obj));
}

function disconnect() {
  clearTimeout(st.retryTimer);
  const s = st.ws;
  st.ws = null;
  st.linked = false;
  st.acting.clear();
  st.chans.clear();
  st.discover.clear();
  try {
    s?.close();
  } catch {}
  void detachAll("已暂停");
}

async function onMessage(m) {
  switch (m.t) {
    case "hello": {
      // 从磁盘加载的解压扩展：客户端带的扩展文件更新了就自己重载一次（同一版本只试一次，防来回重载）
      if (m.expectVersion && m.expectVersion !== VERSION) {
        const { reloadedFor } = await chrome.storage.local.get({ reloadedFor: "" });
        if (reloadedFor !== m.expectVersion) {
          await chrome.storage.local.set({ reloadedFor: m.expectVersion });
          chrome.runtime.reload();
          return;
        }
      }
      st.linked = true;
      st.client = String(m.client || "");
      st.lastError = "";
      st.retry = 0;
      paint();
      break;
    }
    case "ping":
      send({ t: "pong" });
      break;
    case "replaced":
      break; // 同一实例的新连接顶掉了这条旧的：旧 socket 的 onclose 不会再动状态（st.ws 已不是它）
    case "activity":
      if (m.on) st.acting.add(String(m.owner));
      else st.acting.delete(String(m.owner));
      paint();
      break;
    case "open":
      await openChannel(String(m.ch), m.owner || {}, String(m.target || ""));
      break;
    case "close":
      await closeChannel(String(m.ch));
      break;
    case "cdp": {
      const c = st.chans.get(String(m.ch));
      if (!c) send({ t: "res", ch: m.ch, id: m.id, error: "频道没开" });
      else if (c.type === "b") await browserCommand(String(m.ch), c.owner, m.id, m.method, m.params || {});
      else await pageCommand(String(m.ch), c.tab, m.id, m.method, m.params || {});
      break;
    }
    case "rpc":
      await rpc(m.rid, m.op, m.args || {});
      break;
  }
}

// ── 标签归谁 ───────────────────────────────────────────────────────────────────

const tid = (tabId) => `t${tabId}`;
const tabIdOf = (target) => (/^t\d+$/.test(String(target)) ? Number(String(target).slice(1)) : NaN);

function groupOwner(groupId) {
  return st.groups.get(groupId)?.owner || "";
}

// 'mine' = 在这个会话自己的组里；'shared' = 在用户分享的「Web Bridge」组里；null = 这个会话碰不到
function visibility(tab, owner) {
  if (!tab || tab.groupId == null || tab.groupId < 0) return null;
  if (tab.groupId === st.sharedGroup) return "shared";
  return groupOwner(tab.groupId) === owner ? "mine" : null;
}

function ownerLabel(owner) {
  const o = st.owners.get(owner) || [...st.groups.values()].find((g) => g.owner === owner);
  if (!o) return "另一个会话";
  return o.title ? `${o.agent} 的会话「${o.title}」` : `${o.agent} 的另一个会话`;
}

function holderOwner(tabId) {
  const ch = st.holders.get(tabId);
  return ch ? st.chans.get(ch)?.owner || "" : "";
}

function tabInfo(t, owner) {
  const ho = holderOwner(t.id);
  return {
    id: tid(t.id),
    url: t.url || t.pendingUrl || "",
    title: t.title || "",
    active: Boolean(t.active),
    windowId: t.windowId,
    heldBy: ho && ho !== owner ? ownerLabel(ho) : "",
  };
}

function targetInfo(t) {
  const info = { targetId: tid(t.id), type: "page", url: t.url || t.pendingUrl || "", title: t.title || "", attached: st.holders.has(t.id) };
  if (t.openerTabId != null) info.openerId = tid(t.openerTabId);
  return info;
}

async function rpc(rid, op, args) {
  try {
    let result;
    if (op === "list") {
      const owner = String(args.owner || "");
      const tabs = await chrome.tabs.query({});
      result = {
        mine: tabs.filter((t) => visibility(t, owner) === "mine").map((t) => tabInfo(t, owner)),
        shared: tabs.filter((t) => visibility(t, owner) === "shared").map((t) => tabInfo(t, owner)),
      };
    } else if (op === "tab") {
      const t = await chrome.tabs.get(tabIdOf(args.target));
      const w = await chrome.windows.get(t.windowId);
      result = { active: t.active, windowFocused: w.focused, windowState: w.state, url: t.url || "", title: t.title || "" };
    } else throw new Error(`未知 rpc：${op}`);
    send({ t: "rpcres", rid, result });
  } catch (e) {
    send({ t: "rpcres", rid, error: e.message || String(e) });
  }
}

// ── 频道 ─────────────────────────────────────────────────────────────────────

function rememberOwner(owner, meta) {
  if (!owner) return;
  st.owners.set(owner, { by: String(meta.by || "agent"), agent: String(meta.agent || meta.by || "Agent"), title: String(meta.title || "") });
}

async function openChannel(ch, meta, target) {
  const owner = String(meta.key || "");
  rememberOwner(owner, meta);
  if (ch.startsWith("b:")) {
    st.chans.set(ch, { type: "b", owner });
    send({ t: "opened", ch });
    return;
  }
  const tabId = tabIdOf(target);
  try {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new Error("这个标签已经关了");
    }
    if (!visibility(tab, owner)) throw new Error("这个标签不在你的标签组里，也不在用户分享的「Web Bridge」组里");
    const held = st.holders.get(tabId);
    if (held && held !== ch) {
      const h = st.chans.get(held);
      if (h && h.owner !== owner) throw new Error(`这个标签正被 ${ownerLabel(h.owner)} 使用，等它用完或换一个标签`);
      st.chans.delete(held);
      st.holders.delete(tabId);
      send({ t: "closed", ch: held, reason: "同一会话重新附着" });
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (e) {
      // service worker 重启过：调试器其实还挂在我们手里——摘了重挂
      if (!/already attached/i.test(e.message || "")) throw e;
      await chrome.debugger.detach({ tabId }).catch(() => {});
      await chrome.debugger.attach({ tabId }, "1.3");
    }
    st.holders.set(tabId, ch);
    st.chans.set(ch, { type: "p", owner, tab: tabId });
    send({ t: "opened", ch });
    await ensureOverlay(tabId);
    pushOverlay(tabId);
    paint();
  } catch (e) {
    send({ t: "closed", ch, reason: e.message || String(e) });
  }
}

async function closeChannel(ch) {
  const c = st.chans.get(ch);
  st.chans.delete(ch);
  st.discover.delete(ch);
  if (!c || c.type !== "p") return;
  if (st.holders.get(c.tab) !== ch) return;
  st.holders.delete(c.tab);
  await chrome.debugger.detach({ tabId: c.tab }).catch(() => {});
  pushOverlay(c.tab);
  paint();
}

async function detachAll(reason, owner = "") {
  for (const [tabId, ch] of [...st.holders]) {
    const c = st.chans.get(ch);
    if (owner && c?.owner !== owner) continue;
    st.holders.delete(tabId);
    st.chans.delete(ch);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    pushOverlay(tabId);
    send({ t: "closed", ch, reason });
  }
}

chrome.debugger.onEvent.addListener((src, method, params) => {
  const ch = st.holders.get(src.tabId);
  if (ch) send({ t: "evt", ch, method, params });
});

chrome.debugger.onDetach.addListener((src, reason) => {
  const ch = st.holders.get(src.tabId);
  if (!ch) return;
  const owner = st.chans.get(ch)?.owner || "";
  st.holders.delete(src.tabId);
  st.chans.delete(ch);
  pushOverlay(src.tabId);
  const why = reason === "canceled_by_user" ? "用户在浏览器顶部的调试提示条上点了「取消」" : reason === "target_closed" ? "标签关了" : String(reason);
  send({ t: "closed", ch, reason: why });
  // 「正在调试此浏览器」提示条上的「取消」= 叫停
  if (reason === "canceled_by_user") requestStop(owner, "canceled_by_user");
  paint();
});

// ── Target 域（会话用它管理自己的标签：发现 / 新建 / 关闭 / 切换）──────────────────────

async function browserCommand(ch, owner, id, method, params) {
  try {
    let result = {};
    switch (method) {
      case "Target.setDiscoverTargets": {
        if (params.discover) {
          st.discover.add(ch);
          for (const t of await chrome.tabs.query({})) if (visibility(t, owner) === "mine") emitTo(ch, "Target.targetCreated", { targetInfo: targetInfo(t) });
        } else st.discover.delete(ch);
        break;
      }
      case "Target.createTarget": {
        const tab = await createOwnerTab(owner, String(params.url || "about:blank"));
        result = { targetId: tid(tab.id) };
        break;
      }
      case "Target.closeTarget": {
        const tabId = tabIdOf(params.targetId);
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab) {
          result = { success: true };
          break;
        }
        if (visibility(tab, owner) !== "mine" || !st.created.has(tabId)) throw new Error("这个标签不是你开的，不能关（用户的标签只能由他自己关）");
        await chrome.tabs.remove(tabId);
        result = { success: true };
        break;
      }
      case "Target.activateTarget": {
        const tabId = tabIdOf(params.targetId);
        const tab = await chrome.tabs.get(tabId);
        if (!visibility(tab, owner)) throw new Error("这个标签不在你能用的组里");
        await chrome.tabs.update(tabId, { active: true });
        break;
      }
      default:
        throw new Error(`${method} 不能经 Web Bridge 使用`);
    }
    send({ t: "res", ch, id, result });
  } catch (e) {
    send({ t: "res", ch, id, error: e.message || String(e) });
  }
}

function emitTo(ch, method, params) {
  send({ t: "evt", ch, method, params });
}

// 标签的变化推给看得见它的会话（自己组里的，或正附着着它的）
function emitTarget(method, tab, prevOwner = "") {
  for (const ch of st.discover) {
    const owner = st.chans.get(ch)?.owner;
    if (!owner) continue;
    if (method === "Target.targetDestroyed") {
      emitTo(ch, method, { targetId: tid(typeof tab === "number" ? tab : tab.id) });
      continue;
    }
    const sees = visibility(tab, owner) === "mine" || holderOwner(tab.id) === owner || prevOwner === owner;
    if (sees) emitTo(ch, method, { targetInfo: targetInfo(tab) });
  }
}

async function ownerGroup(owner) {
  for (const [gid, meta] of st.groups) {
    if (meta.owner !== owner) continue;
    if ((await validGroup(gid)) >= 0) return gid;
    st.groups.delete(gid);
  }
  return -1;
}

// 新标签开在会话的组所在的窗口（还没有组就开在最近用的窗口并建组）
async function createOwnerTab(owner, url) {
  let gid = await ownerGroup(owner);
  const windowId = gid >= 0 ? (await chrome.tabGroups.get(gid)).windowId : (await lastNormalWindow()).id;
  const tab = await chrome.tabs.create({ windowId, url, active: true });
  st.created.add(tab.id);
  if (gid >= 0) await chrome.tabs.group({ tabIds: [tab.id], groupId: gid });
  else {
    gid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
    const meta = st.owners.get(owner) || { by: "agent", agent: "Agent", title: "" };
    st.groups.set(gid, { owner, ...meta });
  }
  st.tabGroup.set(tab.id, gid);
  await persist();
  paint();
  return tab;
}

async function lastNormalWindow() {
  try {
    return await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  } catch {
    return chrome.windows.create({ url: "about:blank", focused: false });
  }
}

// ── 标签页的 CDP：转发，外加两处「让人看得见」的加工 ───────────────────────────────

async function pageCommand(ch, tabId, id, method, params) {
  if (st.holders.get(tabId) !== ch) {
    send({ t: "res", ch, id, error: "这个标签已经不归你了（被收回或换了会话）" });
    return;
  }
  try {
    let result;
    if (method === "Input.dispatchMouseEvent") await pointerFx(tabId, params);
    if (method === "Page.captureScreenshot") {
      // agent 截图里不要有我们自己的氛围灯和指针
      await overlayCall(tabId, { type: "wb:hide" });
      try {
        result = await captureScreenshot(tabId, params);
      } finally {
        void overlayCall(tabId, { type: "wb:show" });
      }
    } else {
      result = await chrome.debugger.sendCommand({ tabId }, method, params);
    }
    send({ t: "res", ch, id, result: result || {} });
  } catch (e) {
    send({ t: "res", ch, id, error: e.message || String(e) });
  }
}

// 后台标签（用户正看着同一窗口的别的标签）不出新帧，截图会一直等：等不到就把它切到前台再截
async function captureScreenshot(tabId, params) {
  const first = chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", params);
  const timeout = new Promise((r) => setTimeout(() => r(null), 4000));
  const got = await Promise.race([first, timeout]);
  if (got) return got;
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  return chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", params);
}

// 指针先走过去再点：mouseMoved 等页面上的指针动画落到位；按下时出一圈涟漪。
async function pointerFx(tabId, p) {
  if (p.type === "mouseMoved") await overlayCall(tabId, { type: "wb:move", x: p.x, y: p.y });
  else if (p.type === "mousePressed") void overlayCall(tabId, { type: "wb:press", x: p.x, y: p.y });
}

// ── 页面覆盖层（overlay.js）─────────────────────────────────────────────────────

async function ensureOverlay(tabId) {
  const ok = await overlayCall(tabId, { type: "wb:ping" });
  if (ok?.ok) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ["overlay.js"], injectImmediately: true }).catch(() => {});
}

function overlayCall(tabId, msg) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      resolve(null);
    }, 900);
    try {
      chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }, (r) => {
        void chrome.runtime.lastError;
        if (done) return;
        clearTimeout(timer);
        resolve(r ?? null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function overlayState(tabId) {
  const owner = holderOwner(tabId);
  const o = st.owners.get(owner);
  return { type: "wb:state", attached: Boolean(owner), acting: Boolean(owner) && st.acting.has(owner) && st.linked, agent: o?.agent || "Agent" };
}

function pushOverlay(tabId) {
  void overlayCall(tabId, overlayState(tabId));
}

// 被附着的标签导航了：新文档里重新放上覆盖层（只注入附着着的标签，别的页面一概不碰）
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0 || !st.holders.has(d.tabId)) return;
  void ensureOverlay(d.tabId).then(() => pushOverlay(d.tabId));
});

// ── 标签组的进出 ──────────────────────────────────────────────────────────────

// 会话自己的标签里弹出来的新标签（target=_blank / window.open）跟着进那个会话的组。
// Chrome 多半已经把它放进了打开者的组（这时不会再有 groupId 变化的 onUpdated）——当场就告诉那个会话，
// 它才能在动作结果里说「页面新开了一个标签，已切到它」。
chrome.tabs.onCreated.addListener((tab) => {
  st.tabGroup.set(tab.id, tab.groupId);
  if (tab.openerTabId == null) return;
  void (async () => {
    const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
    if (!opener || !st.groups.has(opener.groupId)) return;
    const owner = groupOwner(opener.groupId);
    st.created.add(tab.id);
    if (tab.groupId !== opener.groupId) await chrome.tabs.group({ tabIds: [tab.id], groupId: opener.groupId }).catch(() => {});
    st.tabGroup.set(tab.id, opener.groupId);
    const info = { ...targetInfo({ ...tab, groupId: opener.groupId }), openerId: tid(opener.id) };
    for (const ch of st.discover) if (st.chans.get(ch)?.owner === owner) emitTo(ch, "Target.targetCreated", { targetInfo: info });
    await persist();
  })();
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if ("groupId" in info) {
    const prev = st.tabGroup.get(tabId);
    st.tabGroup.set(tabId, tab.groupId);
    const prevOwner = groupOwner(prev);
    // 附着着它的会话不再看得见它（拖出了组 / 拖进了别的会话的组）= 收回
    const holder = st.holders.get(tabId);
    if (holder) {
      const owner = st.chans.get(holder)?.owner;
      if (!visibility(tab, owner)) {
        st.holders.delete(tabId);
        st.chans.delete(holder);
        void chrome.debugger.detach({ tabId }).catch(() => {});
        pushOverlay(tabId);
        send({ t: "closed", ch: holder, reason: "用户把这个标签拖出了组，收回了授权" });
      }
    }
    if (prevOwner && groupOwner(tab.groupId) !== prevOwner) {
      for (const ch of st.discover) if (st.chans.get(ch)?.owner === prevOwner) emitTo(ch, "Target.targetDestroyed", { targetId: tid(tabId) });
    }
    if (st.groups.has(tab.groupId) && groupOwner(tab.groupId) !== prevOwner) emitTarget("Target.targetCreated", tab);
    paint();
    return;
  }
  if ("title" in info || "url" in info) emitTarget("Target.targetInfoChanged", tab);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const known = st.tabGroup.has(tabId) && (st.groups.has(st.tabGroup.get(tabId)) || st.tabGroup.get(tabId) === st.sharedGroup);
  st.tabGroup.delete(tabId);
  st.created.delete(tabId);
  if (known) emitTarget("Target.targetDestroyed", tabId);
  void persist();
});

chrome.tabGroups.onRemoved.addListener((g) => {
  if (g.id === st.sharedGroup) st.sharedGroup = -1;
  st.groups.delete(g.id);
  void persist();
});

// ── 状态显示：组标题 / 颜色、工具栏徽标、弹窗 ───────────────────────────────────

function statusWord() {
  if (!st.enabled) return "paused";
  if (!st.linked) return "offline";
  return st.acting.size ? "acting" : "ready";
}

const clipTitle = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function paint() {
  const word = statusWord();
  for (const [gid, meta] of st.groups) {
    const acting = st.acting.has(meta.owner) && st.linked;
    const base = `${meta.agent}${meta.title ? ` · ${clipTitle(meta.title, 14)}` : ""}`;
    const title = acting ? `${base} · 操作中` : word === "offline" ? `${base} · 未连接` : word === "paused" ? `${base} · 已暂停` : base;
    chrome.tabGroups.update(gid, { title, color: acting ? "red" : AGENT_COLOR[meta.by] || "cyan" }).catch(() => {});
  }
  if (st.sharedGroup >= 0) {
    const sharedActing = [...st.holders.keys()].some((tabId) => st.tabGroup.get(tabId) === st.sharedGroup && st.acting.has(holderOwner(tabId)));
    const title = sharedActing ? `${SHARED_TITLE} · 操作中` : word === "offline" ? `${SHARED_TITLE} · 未连接` : word === "paused" ? `${SHARED_TITLE} · 已暂停` : SHARED_TITLE;
    chrome.tabGroups.update(st.sharedGroup, { title, color: sharedActing ? "red" : "grey" }).catch(() => {});
  }
  const badge = { paused: ["", "#8a857c"], offline: ["", "#8a857c"], ready: ["", "#282521"], acting: ["●", "#C8412B"] }[word];
  chrome.action.setBadgeText({ text: badge[0] }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: badge[1] }).catch(() => {});
  chrome.action.setTitle({ title: { paused: "Web Bridge · 已暂停", offline: "Web Bridge · 未连接", ready: "Web Bridge · 已连接", acting: "Web Bridge · 正在操作" }[word] }).catch(() => {});
  for (const tabId of st.holders.keys()) pushOverlay(tabId);
  notifyPopup();
}

async function popupState(activeTab) {
  const t = activeTab;
  const restricted = !t || /^(edge|chrome|about:(?!blank)|chrome-extension|extension|view-source|devtools):/i.test(t.url || "") || /microsoftedge\.microsoft\.com\/addons|chromewebstore\.google\.com/i.test(t.url || "");
  const tabs = await chrome.tabs.query({});
  const sessions = [];
  for (const [gid, meta] of st.groups) {
    const n = tabs.filter((x) => x.groupId === gid).length;
    if (!n) continue;
    sessions.push({ owner: meta.owner, agent: meta.agent, title: meta.title, tabs: n, acting: st.acting.has(meta.owner) });
  }
  return {
    status: statusWord(),
    enabled: st.enabled,
    lastError: st.lastError,
    browser: uaSummary(),
    version: VERSION,
    id: st.id.slice(0, 8),
    name: st.name,
    email: st.email,
    port: st.port,
    client: st.client,
    sessions,
    sharedTabs: st.sharedGroup >= 0 ? tabs.filter((x) => x.groupId === st.sharedGroup).length : 0,
    tab: t ? { id: t.id, title: t.title || "", shared: t.groupId >= 0 && t.groupId === st.sharedGroup, owned: st.groups.has(t.groupId), owner: st.groups.get(t.groupId) || null, restricted } : null,
  };
}

function notifyPopup() {
  chrome.runtime.sendMessage({ type: "wb:popup-changed" }).catch(() => {});
}

// owner = '' → 叫停全部会话
function requestStop(owner, reason) {
  send({ t: "stop", owner, reason });
  // 不等客户端：先把手从页面上拿开
  void detachAll("用户叫停", owner);
  if (owner) st.acting.delete(owner);
  else st.acting.clear();
  paint();
}

async function shareTab(tab) {
  st.sharedGroup = await validGroup(st.sharedGroup);
  if (st.sharedGroup >= 0 && (await chrome.tabGroups.get(st.sharedGroup)).windowId === tab.windowId) {
    await chrome.tabs.group({ tabIds: [tab.id], groupId: st.sharedGroup });
  } else {
    // 组只能在一个窗口里：别的窗口的标签另建一个「Web Bridge」组（以最新的为准）
    st.sharedGroup = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  }
  st.tabGroup.set(tab.id, st.sharedGroup);
  await persist();
  paint();
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    await st.ready;
    switch (msg?.type) {
      case "wb:hello": // overlay 注入后来要状态
        reply(sender.tab ? overlayState(sender.tab.id) : null);
        return;
      case "wb:stop": {
        // 页面上的停止 = 停掉正在操作这个标签的会话；弹窗里带 owner（某个会话）或空（全部）
        const owner = sender.tab ? holderOwner(sender.tab.id) : String(msg.owner || "");
        requestStop(owner, sender.tab ? "page-button" : "popup");
        reply({ ok: true });
        return;
      }
      case "popup:get": {
        const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        reply(await popupState(t));
        return;
      }
      case "popup:share": {
        const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (t) await shareTab(t);
        reply({ ok: true });
        return;
      }
      case "popup:unshare": {
        const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (t && t.groupId >= 0 && (t.groupId === st.sharedGroup || st.groups.has(t.groupId))) await chrome.tabs.ungroup(t.id);
        reply({ ok: true });
        return;
      }
      case "popup:name": {
        st.name = String(msg.value || "").replace(/\s+/g, " ").trim().slice(0, 40);
        await chrome.storage.local.set({ name: st.name });
        send({ t: "info", name: st.name, email: st.email });
        reply({ ok: true });
        return;
      }
      case "popup:enabled": {
        st.enabled = Boolean(msg.value);
        await chrome.storage.local.set({ enabled: st.enabled });
        if (st.enabled) {
          st.retry = 0;
          void connect();
        } else {
          disconnect();
        }
        paint();
        reply({ ok: true });
        return;
      }
      case "popup:reconnect":
        st.retry = 0;
        st.email = await profileEmail();
        void connect();
        reply({ ok: true });
        return;
    }
    reply(null);
  })();
  return true;
});
