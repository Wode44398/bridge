'use strict';
// 工作台卡片窗口（Claude 工作台的一张卡被拖出主窗口，?card=）的 preload：窗口是无边框的，
// 卡片自己的标题行当拖拽带，这里只给它管【这扇窗】的三颗窗控——别的本机能力一概不给
// （和拖出来的对话窗一样，页面按网页形态跑）。主进程那边 cardwin:ctl 也只认卡片窗口。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('BridgeCardWindow', Object.freeze({
  minimize: () => ipcRenderer.invoke('cardwin:ctl', 'min'),
  toggleMaximize: () => ipcRenderer.invoke('cardwin:ctl', 'max'),
  close: () => ipcRenderer.invoke('cardwin:ctl', 'close'),
  // 放大 / 还原状态变化（双击标题行、Win+↑、拖到屏幕顶边都会触发）
  onMaximize: (cb) => {
    const h = (_e, on) => { try { cb(!!on); } catch { /* 页面回调出错不影响窗口 */ } };
    ipcRenderer.on('cardwin:max', h);
    return () => ipcRenderer.removeListener('cardwin:max', h);
  },
}));
