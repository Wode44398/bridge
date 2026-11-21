'use strict';

// 右键「压缩…」：直接弹 Windows 11 自带的「创建存档」向导（资源管理器 压缩为 → 其他选项 同一个窗口，
// 格式 7z/zip/tar、压缩方法、级别都在里面）。
//
// 向导是 CommandStore 里的 Windows.CompressTo.Wizard，一个进程内 IExplorerCommand（zipfldr.dll）。
// 主进程不能直接调 COM，于是借 PowerShell -STA 编一小段 C#：SHCreateShellItemArrayFromIDLists 包好
// 选中项 → Invoke。四件事是实测踩出来的：
//   ① Invoke 立即返回，向导窗口与压缩本身都跑在【调用方进程】里——进程得一直泵消息，直到窗口关掉、
//      输出文件不再长大才能退，提前退出等于把窗口和压缩一起掐掉；
//   ② spawn 带 windowsHide 时 STARTUPINFO 里是 SW_HIDE，进程第一次 ShowWindow 会被强制隐藏——先拿个
//      一次性窗口把这次「消耗掉」，向导才看得见；
//   ③ 没有资源管理器的文件夹视图作 site，向导默认存到「文档」；它的地址框是真 Edit 控件，保留它给的
//      文件名（含按上次格式记住的扩展名），只把目录换成选中项所在的文件夹。改格式时它照旧换扩展名；
//   ④ 后台进程抢不到前台（前台锁），合成一次 Alt 键再 SetForegroundWindow，否则窗口压在 bridge 底下。
//
// 选中项路径经 stdin 喂 base64(JSON)（中文路径、命令行长度），结果经 stdout 回 base64。
// 返回 { ok, archive }：archive＝写出来的存档绝对路径；用户点了取消则为空串。

const { spawn } = require('child_process');

const WIZARD_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class BridgeCompressWizard {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] static extern int SHParseDisplayName(string name, IntPtr bc, out IntPtr pidl, uint sfgaoIn, out uint sfgaoOut);
  [DllImport("shell32.dll")] static extern int SHCreateShellItemArrayFromIDLists(uint cidl, [MarshalAs(UnmanagedType.LPArray)] IntPtr[] rgpidl, out IntPtr ppsiItemArray);
  [DllImport("ole32.dll")] static extern void CoTaskMemFree(IntPtr p);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, string l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint ex, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool PeekMessage(out MSG m, IntPtr h, uint a, uint b, uint remove);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG m);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG m);
  [DllImport("user32.dll")] static extern uint MsgWaitForMultipleObjects(uint n, IntPtr[] h, bool all, uint ms, uint mask);
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }
  [ComImport, Guid("a08ce4d0-fa25-44ab-b57c-c7b1c323e0b9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IExplorerCommand {
    [PreserveSig] int GetTitle(IntPtr a, out IntPtr s); [PreserveSig] int GetIcon(IntPtr a, out IntPtr s); [PreserveSig] int GetToolTip(IntPtr a, out IntPtr s);
    [PreserveSig] int GetCanonicalName(out Guid g); [PreserveSig] int GetState(IntPtr a, int slow, out uint state);
    [PreserveSig] int Invoke(IntPtr psiItemArray, IntPtr pbc); [PreserveSig] int GetFlags(out uint f); [PreserveSig] int EnumSubCommands(out IntPtr e); }

  static string Cls(IntPtr h) { var s = new StringBuilder(128); GetClassName(h, s, 128); return s.ToString(); }
  static List<IntPtr> Visible() {
    uint me = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == me && IsWindowVisible(h)) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  static IntPtr FindEdit(IntPtr top) {
    IntPtr hit = IntPtr.Zero;
    EnumChildWindows(top, (h, l) => { if (Cls(h) == "Edit") { hit = h; return false; } return true; }, IntPtr.Zero);
    return hit;
  }
  static string EditText(IntPtr edit) { var s = new StringBuilder(2048); SendMessage(edit, 0x000D, new IntPtr(2048), s); return s.ToString(); }
  static void Pump(uint ms) {
    MsgWaitForMultipleObjects(0, null, false, ms, 0x04FF);
    MSG m; while (PeekMessage(out m, IntPtr.Zero, 0, 0, 1)) { TranslateMessage(ref m); DispatchMessage(ref m); }
  }
  static void Log(string s) { Console.Error.WriteLine(DateTime.Now.ToString("HH:mm:ss.fff") + " " + s); }
  static void Front(IntPtr h) {
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0003); SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x0003);
    SetForegroundWindow(h);
  }
  public static string Run(string[] paths, string destDir, int maxMinutes) {
    var pidls = new IntPtr[paths.Length];
    for (int i = 0; i < paths.Length; i++) { uint o; int h = SHParseDisplayName(paths[i], IntPtr.Zero, out pidls[i], 0, out o); if (h != 0) throw new Exception("parse 0x" + h.ToString("X")); }
    IntPtr arr; int hr = SHCreateShellItemArrayFromIDLists((uint)paths.Length, pidls, out arr);
    foreach (var p in pidls) CoTaskMemFree(p);
    if (hr != 0) throw new Exception("items 0x" + hr.ToString("X"));
    IntPtr dummy = CreateWindowEx(0, "STATIC", "", 0x00CF0000, 0, 0, 1, 1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    if (dummy != IntPtr.Zero) { ShowWindow(dummy, 0); DestroyWindow(dummy); }
    var cmd = (IExplorerCommand)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("812EE37B-5065-4C14-B0D1-A2266454B0C1")));
    hr = cmd.Invoke(arr, IntPtr.Zero);
    if (hr != 0) throw new Exception("invoke 0x" + hr.ToString("X"));
    var start = DateTime.UtcNow; DateTime? emptySince = null; bool seen = false;
    IntPtr wizard = IntPtr.Zero, edit = IntPtr.Zero; string target = ""; int lastCount = -1;
    long lastSize = -1; DateTime sizeSince = DateTime.UtcNow;
    while ((DateTime.UtcNow - start).TotalMinutes < maxMinutes) {
      Pump(200);
      var wins = Visible();
      if (wins.Count != lastCount) {
        lastCount = wins.Count; var names = new List<string>();
        foreach (var w in wins) { var t = new StringBuilder(256); GetWindowText(w, t, 256); names.Add(Cls(w) + ":" + t); }
        Log("windows " + string.Join(" | ", names));
      }
      if (wins.Count > 0) {
        emptySince = null;
        if (!seen) {
          seen = true; wizard = wins[0]; edit = FindEdit(wizard);
          if (edit != IntPtr.Zero && destDir != "") {
            string name = Path.GetFileName(EditText(edit));
            if (name != "") SendMessage(edit, 0x000C, IntPtr.Zero, Path.Combine(destDir, name));
          }
          Front(wizard);
          Console.Out.Write("open\n"); Console.Out.Flush();
        }
        if (edit != IntPtr.Zero && wins.Contains(wizard)) { string t2 = EditText(edit); if (t2 != "") target = t2; }
      } else if (seen) {
        if (emptySince == null) emptySince = DateTime.UtcNow;
        long size = -1; try { if (target != "" && File.Exists(target)) size = new FileInfo(target).Length; } catch {}
        if (size != lastSize) { lastSize = size; sizeSince = DateTime.UtcNow; }
        if ((DateTime.UtcNow - emptySince.Value).TotalSeconds > 4 && (DateTime.UtcNow - sizeSince).TotalSeconds > 3) return size >= 0 ? target : "";
      } else if ((DateTime.UtcNow - start).TotalSeconds > 30) throw new Exception("wizard did not open");
    }
    throw new Exception("timeout");
  }
}
`;

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  // Add-Type 编译时的进度条会以 CLIXML 混进 stderr；窗口标题日志按 UTF-8 出，别按控制台码页乱码
  "$ProgressPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  `Add-Type -TypeDefinition @'\n${WIZARD_SOURCE}\n'@`,
  '$raw = [Console]::In.ReadToEnd()',
  '$data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw.Trim())) | ConvertFrom-Json',
  '$out = [BridgeCompressWizard]::Run([string[]]@($data.paths), [string]$data.dir, 720)',
  "[Console]::Out.Write('done ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($out)))",
].join('\n');

const encodeCommand = (script) => Buffer.from(script, 'utf16le').toString('base64');

// 同一时刻只开一个向导：连点两次菜单不该叠出两个窗口。
let running = null;

// paths：要压缩的绝对路径（同一目录下的若干项）；dir：存档默认放哪（缺省＝第一项所在目录）。
// onOpen：向导窗口出现时回调（前端据此收起「正在打开…」提示）。
function openCompressWizard(paths, { dir = '', onOpen = null, log = null } = {}) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'unsupported' });
  const list = (Array.isArray(paths) ? paths : [paths]).map(String).filter(Boolean);
  if (!list.length) return Promise.resolve({ ok: false, error: 'no paths' });
  if (running) return Promise.resolve({ ok: false, busy: true });
  const destDir = dir || require('path').dirname(list[0]);
  running = new Promise((resolve) => {
    let stdout = '', stderr = '', settled = false, opened = false;
    const done = (result) => { if (!settled) { settled = true; running = null; resolve(result); } };
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeCommand(SCRIPT)], { windowsHide: true });
    } catch (error) { done({ ok: false, error: error.message }); return; }
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (!opened && stdout.includes('open\n')) { opened = true; try { onOpen?.(); } catch {} }
    });
    child.stderr.on('data', (chunk) => { if (stderr.length < 16_384) stderr += chunk; });
    child.on('error', (error) => done({ ok: false, error: error.message }));
    child.on('close', (code) => {
      const m = /done (\S*)/.exec(stdout);
      if (log && stderr.trim()) log(stderr.trim().slice(-2000));
      if (code === 0 && m) return done({ ok: true, opened, archive: Buffer.from(m[1], 'base64').toString('utf8') });
      const reason = (stderr.match(/Exception[^\r\n]*?:\s*"?([^\r\n"]+)/) || [])[1] || stderr.trim().split(/\r?\n/).pop() || `exit ${code}`;
      done({ ok: false, opened, error: reason.slice(0, 300) });
    });
    child.stdin.end(Buffer.from(JSON.stringify({ paths: list, dir: destDir }), 'utf8').toString('base64'));
  });
  return running;
}

module.exports = { openCompressWizard, WIZARD_SOURCE };
