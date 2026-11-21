'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const i18n = require('./i18n.cjs');
const gate = require('./update-gate.cjs');

const CJK = /[一-鿿]/;
function inLang(lang, fn) {
  i18n.setLang(lang);
  try { return fn(); } finally { i18n.setLang('zh'); }
}

test('本机点更新：没轮在跑、也不是临时地址就不问；有轮在跑问三选一，默认「空闲后自动更新」', () => {
  assert.equal(gate.installPrompt({ name: 'X', live: 0, temporary: false }), null);
  const p = gate.installPrompt({ name: 'X', live: 3, temporary: false });
  assert.equal(p.options.buttons.length, 3);
  assert.deepEqual(p.choices, [gate.INSTALL_CHOICE.IDLE, gate.INSTALL_CHOICE.NOW, gate.INSTALL_CHOICE.CANCEL]);
  assert.equal(p.choices[p.options.defaultId], gate.INSTALL_CHOICE.IDLE);
  assert.equal(p.choices[p.options.cancelId], gate.INSTALL_CHOICE.CANCEL);
  assert.match(p.options.message, /3 个对话/);
  assert.doesNotMatch(p.options.detail, /临时地址/);
});

test('本机点更新：临时地址时一定先问，说清地址会变', () => {
  const only = gate.installPrompt({ live: 0, temporary: true });
  assert.deepEqual(only.choices, [gate.INSTALL_CHOICE.IDLE, gate.INSTALL_CHOICE.CANCEL]);
  assert.match(only.options.detail, /临时地址/);
  const both = gate.installPrompt({ live: 1, temporary: true });
  assert.equal(both.options.buttons.length, 3);
  assert.match(both.options.detail, /临时地址/);
});

test('重新配置：有轮在跑或临时地址才问；有轮在跑时默认取消', () => {
  assert.equal(gate.reconfigurePrompt({ live: 0, temporary: false }), null);
  const busy = gate.reconfigurePrompt({ live: 2 });
  assert.equal(busy.defaultId, 1);
  assert.equal(busy.cancelId, 1);
  assert.match(busy.detail, /2 个对话/);
  const temp = gate.reconfigurePrompt({ temporary: true });
  assert.equal(temp.defaultId, 0);
  assert.match(temp.detail, /临时地址/);
});

test('远程更新：不托管服务端照旧直接装；托管着就等空闲；托管着且临时地址直接拒绝', () => {
  assert.deepEqual(gate.remoteDecision({ hosting: false, temporary: true }), { action: 'now' });
  assert.deepEqual(gate.remoteDecision({ hosting: true, temporary: false }), { action: 'idle' });
  const r = gate.remoteDecision({ hosting: true, temporary: true });
  assert.equal(r.action, 'refuse');
  assert.match(r.reason, /临时地址/);
});

test('英文：确认框与说明里没有中文，占位符都填上了', () => {
  inLang('en', () => {
    const p = gate.installPrompt({ name: 'Bridge', live: 1, temporary: true });
    const text = [p.options.title, p.options.message, p.options.detail, ...p.options.buttons].join('\n');
    assert.doesNotMatch(text, CJK);
    assert.doesNotMatch(text, /\{\w+\}/);
    assert.match(p.options.message, /^1 conversation is/);
    assert.match(gate.installPrompt({ live: 4 }).options.message, /^4 conversations are/);
    const rc = gate.reconfigurePrompt({ live: 2, temporary: true });
    assert.doesNotMatch([rc.title, rc.message, rc.detail, ...rc.buttons].join('\n'), CJK);
    assert.doesNotMatch(gate.remoteDecision({ hosting: true, temporary: true }).reason, CJK);
    assert.doesNotMatch(gate.installerExitText(3), CJK);
    const n = gate.afterUpdateNotice({ version: '1.2.3', hosting: true });
    assert.doesNotMatch(n.title + n.body, CJK);
  });
});

// —— 字典完整性：本模块与 main.cjs 里每个 ut('字面量') 都要有英文（UPDATE_EN 或 i18n-en.cjs），占位符两边一致、风格同 i18n.test ——
test('ut() 的键全部有英文，占位符一致、无中文与直撇号/三个点', () => {
  const keys = new Map();
  const re = /\but\(\s*(['`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const f of ['update-gate.cjs', 'main.cjs']) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    let m;
    // eslint-disable-next-line no-new-func
    while ((m = re.exec(src))) keys.set(Function(`return ${m[1]}${m[2]}${m[1]}`)(), f);
  }
  assert.ok(keys.size >= 20, `只扫到 ${keys.size} 个键，扫描器坏了？`);
  const names = (s) => [...new Set(String(s).match(/\{\w+\}/g) || [])].sort().join();
  const problems = [];
  for (const [k, f] of keys) {
    const v = i18n.EN[k] !== undefined ? i18n.EN[k] : gate.UPDATE_EN[k];
    if (v === undefined) { problems.push(`${f}: 缺英文 ${k}`); continue; }
    for (const s of typeof v === 'string' ? [v] : [v.one, v.other]) {
      if (CJK.test(s)) problems.push(`英文里有中文：${k}`);
      if (/'/.test(s)) problems.push(`直撇号：${k}`);
      if (/\.\.\./.test(s)) problems.push(`三个点：${k}`);
      if (names(s) !== names(k)) problems.push(`占位符不一致：${k}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('安装器退出码说人话；成功（0）与未知码不额外说', () => {
  assert.equal(gate.installerExitText(0), '');
  assert.equal(gate.installerExitText(99), '');
  assert.match(gate.installerExitText(7), /占着安装目录/);
  assert.match(gate.installerExitText(-2), /没能按时退出/);
});

test('回执：容 BOM，坏的 / 没退出码的回 null，版本号只留安全字符', () => {
  assert.deepEqual(gate.readReceipt('\uFEFF{"exit":0,"version":"1.2.3","at":"x"}'), { exit: 0, version: '1.2.3', at: 'x' });
  assert.equal(gate.readReceipt(''), null);
  assert.equal(gate.readReceipt('{"version":"1"}'), null);
  assert.equal(gate.readReceipt('{"exit":3,"version":"1<2>"}').version, '12');
});

test('等服务端让位：在等 / 在走 / 不等了 / 走了', () => {
  const now = 100_000;
  assert.equal(gate.handoffPhase({ restart: { pending: true } }, { now, requestedAt: 0 }), 'waiting');
  assert.equal(gate.handoffPhase({ restart: { going: true } }, { now }), 'going');
  // 刚发出请求还没挂上：给宽限，不当成被取消
  assert.equal(gate.handoffPhase({ restart: { pending: false } }, { now, requestedAt: now - 2000 }), 'waiting');
  assert.equal(gate.handoffPhase({ restart: { pending: false } }, { now, requestedAt: now - 20_000 }), 'dropped');
  assert.equal(gate.handoffPhase({}, { now, requestedAt: now - 20_000 }), 'dropped');
  assert.equal(gate.handoffPhase(null, { misses: 1 }), 'waiting');
  assert.equal(gate.handoffPhase(null, { misses: 2 }), 'gone');
});

test('小助手脚本：落成 .ps1 走 -File（不用 -EncodedCommand），路径进单引号字面量（单引号双写）；不给参数就不带 -ArgumentList', () => {
  const dir = "C:\\Users\\O'Neil 用户\\updates";
  const h = gate.relaunchHelper({
    dir, waitPid: 4242, installer: "C:\\Users\\O'Neil 用户\\setup (1).exe", installerArgs: '/VERYSILENT /LOG="C:\\a b\\install.log"',
    receipt: 'C:\\r\\receipt.json', version: '1.2.3<x>', relaunch: { exe: 'C:\\app\\bridge-client.exe', args: [] },
  });
  assert.equal(h.file, 'powershell.exe');
  // 两层都是明文脚本文件：外层只起内层（隐藏窗口）、等它报到；内层才是装更新的脚本
  assert.ok(!h.args.includes('-EncodedCommand'));
  assert.doesNotMatch(h.outer + h.script, /EncodedCommand/);
  assert.equal(h.args[h.args.length - 2], '-File');
  assert.equal(h.args[h.args.length - 1], h.outerPath);
  assert.equal(h.innerPath, path.join(dir, 'install-helper.ps1'));
  assert.match(h.outer, /Start-Process -FilePath 'powershell\.exe' -WindowStyle Hidden -ArgumentList '[^']*-File "C:\\Users\\O''Neil 用户\\updates\\install-helper\.ps1"'/);
  // 外层：等报到标记，等不到写作废标记、以 3 退出
  assert.match(h.outer, /Test-Path -LiteralPath 'C:\\Users\\O''Neil 用户\\updates\\install-helper\.started'\) \{ exit 0 \}/);
  assert.match(h.outer, /install-helper\.cancel'[^\n]*\r\nexit 3$/);
  // 内层：第一件事报到，写不了就不往下走；看见作废标记就不装
  assert.match(h.script.split('\r\n')[1], /WriteAllText\('C:\\Users\\O''Neil 用户\\updates\\install-helper\.started', \[string\]\$PID\) \} catch \{ exit 4 \}/);
  assert.match(h.script, /elseif \(Test-Path -LiteralPath '(?:[^']|'')*install-helper\.cancel'\) \{ \$code = -3 \}/);
  assert.match(h.script, /\$waitPid = 4242/);
  assert.match(h.script, /-FilePath 'C:\\Users\\O''Neil 用户\\setup \(1\)\.exe' -ArgumentList '\/VERYSILENT \/LOG="C:\\a b\\install\.log"'/);
  assert.match(h.script, /"version":"1\.2\.3x"/);
  assert.match(h.script, /\$code -ne -3 -and[^\n]*Start-Process -FilePath 'C:\\app\\bridge-client\.exe' \}/);   // 没参数：不带 -ArgumentList（空串会让 PowerShell 报错）
  const plain = gate.relaunchHelper({ dir: 'C:\\x', installer: 'x.exe' });
  assert.doesNotMatch(plain.script, /ArgumentList|WriteAllText\('C:\\r|bridge-client/);
  assert.throws(() => gate.relaunchHelper({ dir: 'C:\\x' }), /installer/);
  assert.throws(() => gate.relaunchHelper({ installer: 'x.exe' }), /dir/);
});

test('小助手落盘：两段脚本带 BOM（PowerShell 5.1 按 UTF-8 读中文路径），清掉上一次的报到 / 作废标记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-files-'));
  try {
    const h = gate.relaunchHelper({ dir, installer: 'C:\\装\\x.exe' });
    fs.writeFileSync(h.marker, 'old');
    fs.writeFileSync(h.cancel, 'old');
    gate.writeHelperFiles(h);
    assert.equal(fs.existsSync(h.marker), false);
    assert.equal(fs.existsSync(h.cancel), false);
    for (const [file, text] of [[h.innerPath, h.script], [h.outerPath, h.outer]]) {
      const buf = fs.readFileSync(file);
      assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      assert.equal(buf.subarray(3).toString('utf8'), text);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// —— 真跑一次（只在 Windows）：等进程退出 → 跑「安装器」→ 写回执 → 拉起；路径带空格、单引号和中文 ——
const isWin = process.platform === 'win32';
const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const CMD = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
function waitFor(file, ms) {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 200);
    };
    tick();
  });
}
function runHelper(h) {
  gate.writeHelperFiles(h);
  return new Promise((resolve, reject) => {
    const c = spawn(h.file, h.args, { windowsHide: true, stdio: 'ignore' });
    c.once('error', reject);
    c.once('exit', resolve);
  });
}

test('小助手真跑：内层报到后外层才以 0 退出；等被等的进程退出后才装，回执记下安装器退出码，装完拉起', { skip: !isWin, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge upd 更新'q-"));
  try {
    const ran = path.join(dir, 'installer ran.txt');
    const relaunched = path.join(dir, 'relaunched.txt');
    const receipt = path.join(dir, 'receipt.json');
    const script = path.join(dir, 'relaunch me.js');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(relaunched)}, process.argv.slice(2).join(' '))`);
    // 被等的进程：3 秒后退出
    const shell = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'ignore', windowsHide: true });
    const t0 = Date.now();
    const h = gate.relaunchHelper({
      dir, waitPid: shell.pid, waitMs: 20_000,
      installer: CMD,
      installerArgs: `/c echo done> "${ran}" & exit 3`,
      receipt, version: '9.9.9',
      relaunch: { exe: process.execPath, args: [`"${script}"`, '--hidden'] },
      powershell: PS,
    });
    assert.equal(await runHelper(h), 0, '外层没等到内层报到');
    assert.ok(fs.existsSync(h.marker), '外层以 0 退出时内层还没报到');
    assert.ok(await waitFor(receipt, 30_000), '没写回执');
    assert.ok(Date.now() - t0 >= 2800, '没等被等的进程退出就装了');
    assert.ok(fs.existsSync(ran), '「安装器」没跑');
    const r = gate.readReceipt(fs.readFileSync(receipt, 'utf8'));
    assert.equal(r.exit, 3);
    assert.equal(r.version, '9.9.9');
    assert.ok(await waitFor(relaunched, 15_000), '装完没拉起');
    assert.equal(fs.readFileSync(relaunched, 'utf8'), '--hidden');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('小助手真跑：被等的进程到点还在就不装、不拉起，回执 exit=-2', { skip: !isWin, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-alive-'));
  const shell = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const ran = path.join(dir, 'ran.txt');
    const receipt = path.join(dir, 'receipt.json');
    const h = gate.relaunchHelper({
      dir, waitPid: shell.pid, waitMs: 1000,
      installer: CMD,
      installerArgs: `/c echo done> "${ran}"`,
      receipt, version: '1.0.0',
      relaunch: { exe: process.execPath, args: ['-e', '"process.exit(0)"'] },
      powershell: PS,
    });
    assert.equal(await runHelper(h), 0);
    assert.ok(await waitFor(receipt, 30_000), '没写回执');
    assert.equal(fs.existsSync(ran), false);
    assert.equal(gate.readReceipt(fs.readFileSync(receipt, 'utf8')).exit, -2);
  } finally {
    try { shell.kill(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('小助手真跑：内层没报到（被拦）时外层以非 0 退出并留作废标记——壳据此退回老路，不会「壳退了却没人装」', { skip: !isWin, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-blocked-'));
  try {
    const h = gate.relaunchHelper({ dir, startWaitMs: 1500, installer: CMD, installerArgs: '/c exit 0', powershell: PS });
    gate.writeHelperFiles(h);
    // 模拟杀软把内层脚本内容拦掉 / 清空：起得来，但不报到
    fs.writeFileSync(h.innerPath, '\uFEFFexit 0', 'utf8');
    const code = await new Promise((resolve, reject) => {
      const c = spawn(h.file, h.args, { windowsHide: true, stdio: 'ignore' });
      c.once('error', reject);
      c.once('exit', resolve);
    });
    assert.notEqual(code, 0);
    assert.ok(fs.existsSync(h.cancel), '外层没留作废标记');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('小助手真跑：看见作废标记（壳已退回老路自己起了安装器）就不装、不拉，回执 exit=-3', { skip: !isWin, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-cancel-'));
  try {
    const ran = path.join(dir, 'ran.txt');
    const relaunched = path.join(dir, 'relaunched.txt');
    const receipt = path.join(dir, 'receipt.json');
    const script = path.join(dir, 'relaunch.js');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(relaunched)}, 'x')`);
    // 被等的进程 6 秒后退出；外层报到后（壳那边退回老路）写作废标记
    const shell = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'ignore', windowsHide: true });
    const h = gate.relaunchHelper({
      dir, waitPid: shell.pid, waitMs: 20_000, installer: CMD, installerArgs: `/c echo done> "${ran}"`,
      receipt, version: '1.0.0', relaunch: { exe: process.execPath, args: [`"${script}"`] }, powershell: PS,
    });
    assert.equal(await runHelper(h), 0);
    fs.writeFileSync(h.cancel, 'fallback');
    assert.ok(await waitFor(receipt, 30_000), '没写回执');
    assert.equal(gate.readReceipt(fs.readFileSync(receipt, 'utf8')).exit, -3);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(fs.existsSync(ran), false, '作废了还装');
    assert.equal(fs.existsSync(relaunched), false, '作废了还拉起');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
