'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('./autostart.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-autostart-'));

test('本机服务端第一次设置好：默认打开，只替用户决定一次，尊重安装时的明确取消', () => {
  assert.equal(A.defaultDecision({ enabled: false }), 'enable');
  assert.equal(A.defaultDecision({ enabled: true }), 'already');
  assert.equal(A.defaultDecision({ defaulted: true, enabled: false }), 'defaulted', '决定过一次：之后用户关掉的不再打开');
  assert.equal(A.defaultDecision({ packaged: false }), 'unsupported', '开发形态注册的是 electron 本体');
  // 全新安装、装了本机服务端，在任务页上看着默认值（默认勾）明确取消了
  assert.equal(A.defaultDecision({ installer: { startup: false, explicit: true, server: true } }), 'declined');
  assert.equal(A.defaultDecision({ installer: { startup: true, explicit: true, server: true }, enabled: true }), 'already');
  assert.equal(A.defaultDecision({ installer: { startup: false, explicit: true, server: true }, enabled: true }), 'already', '已经开着就只是记一笔');
  // 只装客户端时任务页本来就默认不勾：不是服务端语境下的拒绝（之后照提示重装补服务端组件的人照样默认打开）
  assert.equal(A.defaultDecision({ installer: { startup: false, explicit: true, server: false } }), 'enable');
  assert.equal(A.defaultDecision({ installer: { startup: false, explicit: true } }), 'enable', '没带 server 的不算');
  // 静默安装 / 升级沿用旧选择（不算明确决定）：照默认打开
  assert.equal(A.defaultDecision({ installer: { startup: false, explicit: false, server: true } }), 'enable');
  assert.equal(A.defaultDecision({ installer: null }), 'enable');
  // 之前在 App 里亲手关过：不替他打开
  assert.equal(A.defaultDecision({ appOff: true }), 'off-in-app');
  assert.equal(A.defaultDecision({ appOff: true, installer: { startup: false, explicit: true, server: true } }), 'declined');
  assert.equal(A.defaultDecision({ appOff: true, defaulted: true }), 'defaulted');
});

test('安装器记下的选择：读得到才算，坏文件 / 带 BOM 也不抛', () => {
  const home = tmp();
  assert.equal(A.readInstallerChoice(home), null);
  fs.mkdirSync(path.join(home, 'config'));
  fs.writeFileSync(path.join(home, 'config', 'installer.json'), '\uFEFF{"startup":false,"explicit":true}');
  assert.deepEqual(A.readInstallerChoice(home), { startup: false, explicit: true, server: false }, '没带 server 字段的当 false');
  fs.writeFileSync(path.join(home, 'config', 'installer.json'), '{"startup":false,"explicit":true,"server":true}');
  assert.deepEqual(A.readInstallerChoice(home), { startup: false, explicit: true, server: true });
  fs.writeFileSync(path.join(home, 'config', 'installer.json'), '{oops');
  assert.equal(A.readInstallerChoice(home), null);
  fs.rmSync(home, { recursive: true, force: true });
});

test('启动文件夹：只认目标是本程序的快捷方式（产品名随渠道变，不按名字找）', () => {
  const dir = tmp();
  const exe = path.join(dir, 'Programs', 'bridge-client', 'desktop', 'bridge-client.exe');
  const targets = {
    'Bridge.lnk': exe,
    'My Fork.lnk': exe.toUpperCase(),          // 大小写不同也是它
    'Other.lnk': 'C:\\Other\\other.exe',
    'broken.lnk': null,
  };
  for (const name of Object.keys(targets)) fs.writeFileSync(path.join(dir, name), '');
  fs.writeFileSync(path.join(dir, 'notes.txt'), '');
  const readLink = (p) => {
    const t = targets[path.basename(p)];
    if (t === null) throw new Error('bad link');
    return { target: t };
  };
  const found = A.startupShortcuts({ dir, execPath: exe, readLink }).map((p) => path.basename(p)).sort();
  assert.deepEqual(found, ['Bridge.lnk', 'My Fork.lnk']);
  assert.deepEqual(A.startupShortcuts({ dir: path.join(dir, 'nope'), execPath: exe, readLink }), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('开关：Run 键或启动文件夹任一在就算开；关掉时两种 Run 键变体与本程序的快捷方式一并撤', () => {
  const appData = tmp();
  const dir = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  fs.mkdirSync(dir, { recursive: true });
  const exe = path.join(appData, 'bridge-client.exe');
  let runKey = false;
  const calls = [];
  const app = {
    isPackaged: true,
    getLoginItemSettings: () => ({ openAtLogin: runKey, executableWillLaunchAtLogin: runKey }),
    setLoginItemSettings: (o) => { calls.push(o); runKey = o.openAtLogin && o.args.length > 0; },
  };
  const shell = { readShortcutLink: (p) => ({ target: path.basename(p) === 'Other.lnk' ? 'C:\\x.exe' : exe }) };
  const auto = A.createAutostart({ app, shell, appData, execPath: exe });
  assert.deepEqual(auto.state(), { supported: true, enabled: false });
  // 安装器放了快捷方式：算开
  fs.writeFileSync(path.join(dir, 'Bridge.lnk'), '');
  fs.writeFileSync(path.join(dir, 'Other.lnk'), '');
  assert.equal(auto.state().enabled, true);
  auto.set(false);
  assert.equal(fs.existsSync(path.join(dir, 'Bridge.lnk')), false, '本程序的快捷方式撤掉');
  assert.equal(fs.existsSync(path.join(dir, 'Other.lnk')), true, '别的程序的不碰');
  assert.deepEqual(calls.map((c) => [c.openAtLogin, c.args.join(' ')]), [[false, '--hidden'], [false, '']]);
  assert.equal(auto.state().enabled, false);
  auto.set(true);
  assert.deepEqual(calls.at(-1), { openAtLogin: true, args: ['--hidden'] });
  assert.equal(auto.state().enabled, true);
  // 开发形态不支持
  assert.deepEqual(A.createAutostart({ app: { ...app, isPackaged: false }, shell, appData, execPath: exe }).state(), { supported: false, enabled: false });
  // 没给数据根：不写「App 里关过」标记
  assert.equal(auto.turnedOffInApp(), false);
  fs.rmSync(appData, { recursive: true, force: true });
});

test('App 里关掉开机自启写下标记（安装器升级据此不建回快捷方式），打开时清掉', () => {
  const appData = tmp();
  const home = tmp();
  const exe = path.join(appData, 'bridge-client.exe');
  const app = { isPackaged: true, getLoginItemSettings: () => ({}), setLoginItemSettings: () => {} };
  const shell = { readShortcutLink: () => ({ target: exe }) };
  const auto = A.createAutostart({ app, shell, appData, execPath: exe, clientHome: home });
  const marker = path.join(home, A.OFF_MARKER);
  // 路径与 installer/bridge-client.iss 的 StartupTurnedOffInApp 读的同一个
  assert.equal(A.OFF_MARKER, path.join('config', 'autostart-off.json'));
  assert.equal(auto.turnedOffInApp(), false);
  auto.set(false);                                   // config 目录还没有也照写
  assert.equal(fs.existsSync(marker), true);
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).off, true);
  assert.equal(auto.turnedOffInApp(), true);
  auto.set(true);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(auto.turnedOffInApp(), false);
  auto.set(true);                                    // 本来就没有标记：不抛
  // 标记写不进去（数据根是个文件）：开关本身照常完成，不抛
  const bad = path.join(home, 'not-a-dir');
  fs.writeFileSync(bad, '');
  assert.doesNotThrow(() => A.createAutostart({ app, shell, appData, execPath: exe, clientHome: bad }).set(false));
  fs.rmSync(appData, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('安装器与壳对标记路径、installer.json 字段的约定一致', () => {
  const iss = fs.readFileSync(path.join(__dirname, '..', 'installer', 'bridge-client.iss'), 'utf8');
  assert.match(iss, /\{localappdata\}\\bridge-client\\config\\autostart-off\.json/, 'StartupTurnedOffInApp 读的路径');
  assert.match(iss, /Tasks: startup; Check: StartupShortcutWanted;/, '启动文件夹快捷方式受 App 标记约束');
  assert.match(iss, /"explicit":true,"server":true/, 'installer.json 带 server 字段');
  assert.match(iss, /not WizardIsComponentSelected\('server'\) then exit/, '只在装了本机服务端时记明确选择');
});
