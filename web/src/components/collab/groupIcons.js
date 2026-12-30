// 会话菜单与主页菜单里工作组那几项的线稿图标（24 格、1.7 线宽，同 menus.js 的那几枚）。四页的菜单都收 svg 字符串。
const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;   // i18n-ignore 图标
export const GROUP_ICONS = {
  pause: svg('<path d="M8.7 6v12M15.3 6v12"/>'),
  resume: svg('<path d="M8.2 6.1v11.8a.8.8 0 0 0 1.2.68l9.5-5.9a.8.8 0 0 0 0-1.36l-9.5-5.9a.8.8 0 0 0-1.2.68Z"/>'),
  create: svg('<path d="M20 11.2a7.6 7.6 0 0 1-7.9 7.3 8.6 8.6 0 0 1-3-.55L4.6 19.4l1.3-3.7a7 7 0 0 1-1.7-4.5 7.6 7.6 0 0 1 7.9-7.3 7.6 7.6 0 0 1 7.9 7.3Z"/><path d="M12.1 8.3v5.8M9.2 11.2H15"/>'),
  join: svg('<circle cx="9.5" cy="8.5" r="3.2"/><path d="M3.5 19v-.8a4.7 4.7 0 0 1 4.7-4.7h2.6a4.7 4.7 0 0 1 3.4 1.45M18 13.6v6M15 16.6h6"/>'),
  leave: svg('<path d="M10.5 4.5H7A2 2 0 0 0 5 6.5v11a2 2 0 0 0 2 2h3.5M10.5 12h9M16.2 8.7l3.3 3.3-3.3 3.3"/>'),
};
