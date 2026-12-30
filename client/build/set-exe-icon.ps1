<#
.SYNOPSIS
  把 .ico 写进 exe 的 PE 图标资源（替换 Electron 默认原子图标）。

.DESCRIPTION
  任务栏在窗口的 AppUserModelID 找不到有效快捷方式时、资源管理器看 exe、Windows 搜索的兜底，
  都取 exe 自身的图标资源；只给 BrowserWindow 传 icon 盖不住这几处。
  不引外部工具（rcedit/resedit 要下载）：直接调 kernel32 的 Begin/Update/EndUpdateResource——
  删掉原有全部 RT_GROUP_ICON / RT_ICON（所有语言），再按原首个图标组的名字与语言写回新图标组，
  exe 的「主图标」（最小 ID 的组）就是它。ICO 里 PNG 压缩帧原样作 RT_ICON 数据（Vista+ 支持）。
  exe 被占用（壳在运行）时 BeginUpdateResource 会失败，脚本直接 throw。
#>
param(
  [Parameter(Mandatory=$true)][string]$Exe,
  [Parameter(Mandatory=$true)][string]$Icon
)
$ErrorActionPreference = 'Stop'
$Exe = [System.IO.Path]::GetFullPath($Exe)
$Icon = [System.IO.Path]::GetFullPath($Icon)
if (-not (Test-Path -LiteralPath $Exe)) { throw "找不到 exe：$Exe" }
if (-not (Test-Path -LiteralPath $Icon)) { throw "找不到 ico：$Icon" }

if (-not ('BridgeExeIcon' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;

public static class BridgeExeIcon {
  const uint LOAD_LIBRARY_AS_DATAFILE = 0x2;
  static readonly IntPtr RT_ICON = (IntPtr)3;
  static readonly IntPtr RT_GROUP_ICON = (IntPtr)14;

  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr LoadLibraryEx(string f, IntPtr h, uint flags);
  [DllImport("kernel32", SetLastError = true)] static extern bool FreeLibrary(IntPtr h);
  delegate bool EnumNameProc(IntPtr h, IntPtr type, IntPtr name, IntPtr param);
  delegate bool EnumLangProc(IntPtr h, IntPtr type, IntPtr name, ushort lang, IntPtr param);
  [DllImport("kernel32", SetLastError = true)] static extern bool EnumResourceNames(IntPtr h, IntPtr type, EnumNameProc cb, IntPtr p);
  [DllImport("kernel32", SetLastError = true)] static extern bool EnumResourceLanguages(IntPtr h, IntPtr type, IntPtr name, EnumLangProc cb, IntPtr p);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr BeginUpdateResource(string f, bool deleteExisting);
  [DllImport("kernel32", SetLastError = true)] static extern bool UpdateResource(IntPtr h, IntPtr type, IntPtr name, ushort lang, byte[] data, uint size);
  [DllImport("kernel32", SetLastError = true)] static extern bool EndUpdateResource(IntPtr h, bool discard);

  class Res { public IntPtr Type; public object Name; public ushort Lang; }

  static object NameOf(IntPtr p) { return ((long)p >> 16) == 0 ? (object)(int)(long)p : Marshal.PtrToStringUni(p); }

  static List<Res> Collect(IntPtr mod, IntPtr type) {
    var names = new List<object>();
    EnumResourceNames(mod, type, (h, t, n, p) => { names.Add(NameOf(n)); return true; }, IntPtr.Zero);
    var list = new List<Res>();
    foreach (var name in names) {
      IntPtr np = name is int ? (IntPtr)(int)name : Marshal.StringToHGlobalUni((string)name);
      try {
        EnumResourceLanguages(mod, type, np, (h, t, n, l, p) => { list.Add(new Res { Type = type, Name = name, Lang = l }); return true; }, IntPtr.Zero);
      } finally { if (!(name is int)) Marshal.FreeHGlobal(np); }
    }
    return list;
  }

  static bool Update(IntPtr h, IntPtr type, object name, ushort lang, byte[] data) {
    IntPtr np = name is int ? (IntPtr)(int)name : Marshal.StringToHGlobalUni((string)name);
    try { return UpdateResource(h, type, np, lang, data, data == null ? 0u : (uint)data.Length); }
    finally { if (!(name is int)) Marshal.FreeHGlobal(np); }
  }

  public static string Apply(string exe, string ico) {
    byte[] icoBytes = File.ReadAllBytes(ico);
    var br = new BinaryReader(new MemoryStream(icoBytes));
    if (br.ReadUInt16() != 0 || br.ReadUInt16() != 1) throw new Exception("不是 ICO 文件");
    int count = br.ReadUInt16();
    var entries = new List<byte[]>();   // 每帧 16 字节目录项
    var images = new List<byte[]>();
    for (int i = 0; i < count; i++) {
      byte[] e = br.ReadBytes(16);
      uint size = BitConverter.ToUInt32(e, 8), off = BitConverter.ToUInt32(e, 12);
      byte[] img = new byte[size];
      Array.Copy(icoBytes, off, img, 0, size);
      entries.Add(e); images.Add(img);
    }

    IntPtr mod = LoadLibraryEx(exe, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE);
    if (mod == IntPtr.Zero) throw new Exception("LoadLibraryEx 失败：" + Marshal.GetLastWin32Error());
    List<Res> groups, icons;
    try { groups = Collect(mod, RT_GROUP_ICON); icons = Collect(mod, RT_ICON); }
    finally { FreeLibrary(mod); }

    object groupName = 1; ushort lang = 1033;
    if (groups.Count > 0) {
      // 主图标 = 排在最前的组：整数 ID 最小者优先，其次字符串名（资源目录的排序规则）
      groups.Sort((a, b) => {
        bool ai = a.Name is int, bi = b.Name is int;
        if (ai != bi) return ai ? 1 : -1;   // 字符串名在整数 ID 之前
        return ai ? ((int)a.Name).CompareTo((int)b.Name) : string.CompareOrdinal((string)a.Name, (string)b.Name);
      });
      groupName = groups[0].Name; lang = groups[0].Lang;
    }

    IntPtr h = BeginUpdateResource(exe, false);
    if (h == IntPtr.Zero) throw new Exception("BeginUpdateResource 失败（exe 被占用？）：" + Marshal.GetLastWin32Error());
    bool ok = false;
    try {
      foreach (var r in groups) if (!Update(h, RT_GROUP_ICON, r.Name, r.Lang, null)) throw new Exception("删除旧图标组失败：" + Marshal.GetLastWin32Error());
      foreach (var r in icons) if (!Update(h, RT_ICON, r.Name, r.Lang, null)) throw new Exception("删除旧图标帧失败：" + Marshal.GetLastWin32Error());
      var grp = new MemoryStream(); var bw = new BinaryWriter(grp);
      bw.Write((ushort)0); bw.Write((ushort)1); bw.Write((ushort)count);
      for (int i = 0; i < count; i++) {
        byte[] e = entries[i];
        bw.Write(e, 0, 12);                 // 宽/高/色数/保留/平面/位深/字节数
        bw.Write((ushort)(i + 1));          // 文件偏移 → RT_ICON 的 ID
        if (!Update(h, RT_ICON, i + 1, lang, images[i])) throw new Exception("写图标帧失败：" + Marshal.GetLastWin32Error());
      }
      bw.Flush();
      if (!Update(h, RT_GROUP_ICON, groupName, lang, grp.ToArray())) throw new Exception("写图标组失败：" + Marshal.GetLastWin32Error());
      ok = true;
    } finally {
      if (!EndUpdateResource(h, !ok) && ok) throw new Exception("EndUpdateResource 失败：" + Marshal.GetLastWin32Error());
    }
    return string.Format("group={0} lang={1} frames={2}（替换旧组 {3} 个、旧帧 {4} 个）", groupName, lang, count, groups.Count, icons.Count);
  }
}
'@
}

$r = [BridgeExeIcon]::Apply($Exe, $Icon)
Write-Host "  exe 图标已写入：$r" -ForegroundColor DarkGray
