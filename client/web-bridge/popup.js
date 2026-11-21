const $ = (id) => document.getElementById(id);

const LINES = {
  paused: ["已暂停", "打开右上角开关，bridge 的 agent 才能用这个浏览器。"],
  offline: ["未连接", ""],
  ready: ["已连接 bridge", "agent 需要用你的浏览器时，会在以会话命名的标签组里工作。"],
  acting: ["agent 正在操作", "页面四边的朱色光表示它正在动手。"],
};

let editingName = false;

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: "popup:get" });
  if (!s) return;
  $("enabled").checked = s.enabled;
  $("status").dataset.s = s.status;
  const [line, hint] = LINES[s.status];
  $("statusLine").textContent = line;
  $("statusHint").textContent = s.status === "offline" ? s.lastError || "正在找本机的 bridge 桌面客户端…" : hint;

  const list = $("sessions");
  list.textContent = "";
  for (const x of s.sessions) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.className = x.acting ? "who acting" : "who";
    label.textContent = `${x.agent}${x.title ? ` · ${x.title}` : ""}`;
    const n = document.createElement("span");
    n.className = "count";
    n.textContent = `${x.tabs} 个标签`;
    const stop = document.createElement("button");
    stop.className = "mini";
    stop.textContent = "停止";
    stop.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "wb:stop", owner: x.owner });
      refresh();
    });
    li.append(label, n, stop);
    list.append(li);
  }
  $("sessionBox").hidden = !s.sessions.length;
  $("stopAll").hidden = s.sessions.length < 2 && s.status !== "acting";

  const t = s.tab;
  $("tabBox").hidden = !t || !s.enabled;
  if (t) {
    $("tabTitle").textContent = t.title ? `当前标签：${t.title}` : "当前标签";
    const inside = t.shared || t.owned;
    $("share").hidden = inside;
    $("unshare").hidden = !inside;
    $("share").disabled = t.restricted;
    $("tabNote").textContent = t.restricted
      ? "浏览器自己的页面（设置、扩展商店等）不能交给 agent。"
      : t.shared
        ? "这个标签在「Web Bridge」组里，每个会话都能接手它。"
        : t.owned
          ? `这个标签属于 ${t.owner.agent}${t.owner.title ? ` 的会话「${t.owner.title}」` : " 的一个会话"}。`
          : "";
  }
  if (!editingName) $("name").value = s.name;
  $("name").placeholder = s.email ? `默认：${s.browser.split(" ")[0]} · ${s.email}` : `默认：${s.browser}`;
  $("sub").textContent = `${s.browser.split(" ")[0]} · bridge 的浏览器通道`;
  $("meta").textContent = `${s.browser} · 扩展 ${s.version} · id ${s.id}${s.port ? ` · 端口 ${s.port}` : ""}${s.sharedTabs ? ` · 已分享 ${s.sharedTabs} 个标签` : ""}`;
}

$("enabled").addEventListener("change", async (e) => {
  await chrome.runtime.sendMessage({ type: "popup:enabled", value: e.target.checked });
  refresh();
});
$("stopAll").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "wb:stop", owner: "" });
  refresh();
});
$("share").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "popup:share" });
  refresh();
});
$("unshare").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "popup:unshare" });
  refresh();
});
$("name").addEventListener("focus", () => (editingName = true));
$("nameForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await chrome.runtime.sendMessage({ type: "popup:name", value: $("name").value });
  $("nameNote").textContent = r?.ok ? "已保存，agent 下次列浏览器时就用这个名字。" : "保存失败";
  editingName = false;
  refresh();
});

chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === "wb:popup-changed") refresh();
});

refresh();
chrome.runtime.sendMessage({ type: "popup:reconnect" });
