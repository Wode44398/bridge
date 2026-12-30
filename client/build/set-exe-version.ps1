<#
.SYNOPSIS
  改写 exe 的版本信息（RT_VERSION 里的字符串表）：产品名、文件描述、公司、内部名、原始文件名。

.DESCRIPTION
  Electron 发行版的 exe 版本信息全是 Electron 默认值，改名成 bridge-client.exe 之后：
    · Windows 搜索、任务管理器、「打开方式」、通知设置里显示的都是「Electron」；
    · Electron 发系统通知时按 exe 的 ProductName 在开始菜单根目录找 / 建 <产品名>.lnk 来登记通知激活器
     （electron/shell/browser/notifications/win/windows_toast_activator.cc 的 EnsureShortcut），
      于是用户的开始菜单里凭空多出一张「Electron.lnk」，搜索里也就多出一个叫 Electron 的应用。
  与 set-exe-icon.ps1 同一路数：不引外部工具（rcedit 要下载），直接用 kernel32 的 Begin/Update/EndUpdateResource——
  读出原版本资源、按 VS_VERSIONINFO 结构解析、替换 / 补上这几个字符串、原样序列化回去。
  FileVersion / ProductVersion 与固定版本号（VS_FIXEDFILEINFO）不动：它们仍是 Electron 的版本，排障时有用。
  exe 被占用（壳在运行）时 BeginUpdateResource 会失败，脚本直接 throw。
#>
param(
  [Parameter(Mandatory=$true)][string]$Exe,
  [Parameter(Mandatory=$true)][string]$ProductName,
  [string]$CompanyName = '',
  [string]$InternalName = 'bridge-client'
)
$ErrorActionPreference = 'Stop'
$Exe = [System.IO.Path]::GetFullPath($Exe)
if (-not (Test-Path -LiteralPath $Exe)) { throw "找不到 exe：$Exe" }
if (-not $CompanyName) { $CompanyName = $ProductName }

if (-not ('BridgeExeVersion' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class BridgeExeVersion {
  const uint LOAD_LIBRARY_AS_DATAFILE = 0x2;
  static readonly IntPtr RT_VERSION = (IntPtr)16;

  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr LoadLibraryEx(string f, IntPtr h, uint flags);
  [DllImport("kernel32", SetLastError = true)] static extern bool FreeLibrary(IntPtr h);
  delegate bool EnumNameProc(IntPtr h, IntPtr type, IntPtr name, IntPtr param);
  delegate bool EnumLangProc(IntPtr h, IntPtr type, IntPtr name, ushort lang, IntPtr param);
  [DllImport("kernel32", SetLastError = true)] static extern bool EnumResourceNames(IntPtr h, IntPtr type, EnumNameProc cb, IntPtr p);
  [DllImport("kernel32", SetLastError = true)] static extern bool EnumResourceLanguages(IntPtr h, IntPtr type, IntPtr name, EnumLangProc cb, IntPtr p);
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr FindResourceEx(IntPtr h, IntPtr type, IntPtr name, ushort lang);
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr LoadResource(IntPtr h, IntPtr res);
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr LockResource(IntPtr data);
  [DllImport("kernel32", SetLastError = true)] static extern uint SizeofResource(IntPtr h, IntPtr res);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr BeginUpdateResource(string f, bool deleteExisting);
  [DllImport("kernel32", SetLastError = true)] static extern bool UpdateResource(IntPtr h, IntPtr type, IntPtr name, ushort lang, byte[] data, uint size);
  [DllImport("kernel32", SetLastError = true)] static extern bool EndUpdateResource(IntPtr h, bool discard);

  // VS_VERSIONINFO 的一个节点：wLength / wValueLength / wType + 键名 + 值 + 子节点，全部按 4 字节对齐
  public class Node { public string Key; public ushort Type; public byte[] Value; public List<Node> Children = new List<Node>(); }

  static int Align(int p) { return (p + 3) & ~3; }

  static Node Parse(byte[] b, int off) {
    int len = BitConverter.ToUInt16(b, off);
    int valLen = BitConverter.ToUInt16(b, off + 2);
    int type = BitConverter.ToUInt16(b, off + 4);
    int end = Math.Min(b.Length, off + len);
    int p = off + 6;
    var sb = new StringBuilder();
    while (p + 1 < end) { char c = (char)BitConverter.ToUInt16(b, p); p += 2; if (c == 0) break; sb.Append(c); }
    p = Align(p);
    var n = new Node { Key = sb.ToString(), Type = (ushort)type };
    int valBytes = type == 1 ? valLen * 2 : valLen;
    valBytes = Math.Max(0, Math.Min(valBytes, end - p));
    n.Value = new byte[valBytes];
    Array.Copy(b, p, n.Value, 0, valBytes);
    p = Align(p + valBytes);
    while (p + 6 <= end) {
      int childLen = BitConverter.ToUInt16(b, p);
      if (childLen == 0) break;
      n.Children.Add(Parse(b, p));
      p = Align(p + childLen);
    }
    return n;
  }

  static void Pad(MemoryStream ms) { while (ms.Length % 4 != 0) ms.WriteByte(0); }

  static byte[] Write(Node n) {
    var ms = new MemoryStream();
    var w = new BinaryWriter(ms);
    w.Write((ushort)0);   // wLength：最后回填
    w.Write((ushort)(n.Type == 1 ? n.Value.Length / 2 : n.Value.Length));
    w.Write(n.Type);
    foreach (char c in n.Key) w.Write((ushort)c);
    w.Write((ushort)0);
    w.Flush(); Pad(ms);
    w.Write(n.Value);
    foreach (var child in n.Children) { w.Flush(); Pad(ms); w.Write(Write(child)); }
    w.Flush();
    byte[] bytes = ms.ToArray();
    if (bytes.Length > 0xFFFF) throw new Exception("版本资源过大");
    BitConverter.GetBytes((ushort)bytes.Length).CopyTo(bytes, 0);
    return bytes;
  }

  static void SetStrings(Node root, Dictionary<string, string> values) {
    Node sfi = root.Children.Find(c => c.Key == "StringFileInfo");
    if (sfi == null) {
      sfi = new Node { Key = "StringFileInfo", Type = 1, Value = new byte[0] };
      root.Children.Insert(0, sfi);
    }
    if (sfi.Children.Count == 0) sfi.Children.Add(new Node { Key = "040904b0", Type = 1, Value = new byte[0] });
    foreach (var table in sfi.Children) {
      foreach (var kv in values) {
        byte[] val = Encoding.Unicode.GetBytes(kv.Value + "\0");
        Node hit = table.Children.Find(c => c.Key == kv.Key);
        if (hit == null) table.Children.Add(new Node { Key = kv.Key, Type = 1, Value = val });
        else { hit.Type = 1; hit.Value = val; }
      }
    }
  }

  static object NameOf(IntPtr p) { return ((long)p >> 16) == 0 ? (object)(int)(long)p : Marshal.PtrToStringUni(p); }

  public static string Apply(string exe, string product, string company, string internalName, string original) {
    var values = new Dictionary<string, string> {
      { "ProductName", product }, { "FileDescription", product }, { "CompanyName", company },
      { "InternalName", internalName }, { "OriginalFilename", original },
    };
    IntPtr mod = LoadLibraryEx(exe, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE);
    if (mod == IntPtr.Zero) throw new Exception("LoadLibraryEx 失败：" + Marshal.GetLastWin32Error());
    var found = new List<KeyValuePair<object, ushort>>();
    var blobs = new List<byte[]>();
    try {
      var names = new List<object>();
      EnumResourceNames(mod, RT_VERSION, (h, t, n, p) => { names.Add(NameOf(n)); return true; }, IntPtr.Zero);
      foreach (var name in names) {
        IntPtr np = name is int ? (IntPtr)(int)name : Marshal.StringToHGlobalUni((string)name);
        try {
          var langs = new List<ushort>();
          EnumResourceLanguages(mod, RT_VERSION, np, (h, t, n, l, p) => { langs.Add(l); return true; }, IntPtr.Zero);
          foreach (var lang in langs) {
            IntPtr res = FindResourceEx(mod, RT_VERSION, np, lang);
            if (res == IntPtr.Zero) continue;
            uint size = SizeofResource(mod, res);
            IntPtr ptr = LockResource(LoadResource(mod, res));
            byte[] data = new byte[size];
            Marshal.Copy(ptr, data, 0, (int)size);
            found.Add(new KeyValuePair<object, ushort>(name, lang));
            blobs.Add(data);
          }
        } finally { if (!(name is int)) Marshal.FreeHGlobal(np); }
      }
    } finally { FreeLibrary(mod); }
    if (found.Count == 0) throw new Exception("exe 里没有版本资源（RT_VERSION）");

    IntPtr h2 = BeginUpdateResource(exe, false);
    if (h2 == IntPtr.Zero) throw new Exception("BeginUpdateResource 失败（exe 被占用？）：" + Marshal.GetLastWin32Error());
    bool ok = false;
    try {
      for (int i = 0; i < found.Count; i++) {
        Node root = Parse(blobs[i], 0);
        if (root.Key != "VS_VERSION_INFO") throw new Exception("版本资源格式不认识：" + root.Key);
        SetStrings(root, values);
        byte[] outBytes = Write(root);
        object name = found[i].Key;
        IntPtr np = name is int ? (IntPtr)(int)name : Marshal.StringToHGlobalUni((string)name);
        try {
          if (!UpdateResource(h2, RT_VERSION, np, found[i].Value, outBytes, (uint)outBytes.Length))
            throw new Exception("写版本资源失败：" + Marshal.GetLastWin32Error());
        } finally { if (!(name is int)) Marshal.FreeHGlobal(np); }
      }
      ok = true;
    } finally {
      if (!EndUpdateResource(h2, !ok) && ok) throw new Exception("EndUpdateResource 失败：" + Marshal.GetLastWin32Error());
    }
    return string.Format("改写 {0} 份版本资源", found.Count);
  }
}
'@
}

$r = [BridgeExeVersion]::Apply($Exe, $ProductName, $CompanyName, $InternalName, [System.IO.Path]::GetFileName($Exe))
# 读回来核对：Windows 自己解析出来的就是搜索 / 任务管理器会显示的
$vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($Exe)
if ($vi.ProductName -ne $ProductName -or $vi.FileDescription -ne $ProductName) {
  throw "版本信息写进去了但读回来不对：ProductName=$($vi.ProductName) FileDescription=$($vi.FileDescription)"
}
Write-Host ("  exe 版本信息已写入：{0}（产品名 {1}，原始文件名 {2}，文件版本 {3}）" -f $r, $vi.ProductName, $vi.OriginalFilename, $vi.FileVersion) -ForegroundColor DarkGray
