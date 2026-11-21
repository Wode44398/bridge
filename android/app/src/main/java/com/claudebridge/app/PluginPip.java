package com.claudebridge.app;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

/** 主界面进画中画时，同一任务里压着插件页怎么办。
    系统让一个活动进小窗时，所在任务里只要还有别的活动，就把它单独拆进一个新任务；Android 11 及以下放大回来也不归位。
    nav / pick 交接后插件页压在主界面下面，主界面一进小窗，原任务里就只剩插件页：最近任务里多出一条，点图标进到只有插件页的任务，
    在那儿按返回任务直接空掉。所以：
      · 按 Home 自动进小窗（12+ 的 setAutoEnterEnabled、8–11 的 onUserLeaveHint）在插件页压着时不进——那一刻来不及先把它关掉；
      · 用户点小窗按钮是明确要看小窗：先关掉插件页（主界面记录清空，前端问 hasPluginPage 得到假，「原生返回」随之作废），
        等它真的出了栈再进。只把它标成正在关还不够：老版本系统数任务里的活动时把正在关的也算进去。 */
final class PluginPip {
    private PluginPip() {}

    private static final long TICK_MS = 80;
    private static final long LIMIT_MS = 1500;

    /** 任务栈里压着一条插件页记录（活着的实例，或实例被回收后留下的记录）。 */
    static boolean pageBehind() { return PluginPageActivity.resumable(); }

    /** 点小窗按钮（UI 线程调）。close：主界面关插件页的那一套（死记录要先清扫，主界面会短暂让开）；enter：真正进小窗。
        等的是「实例与记录都没了、主界面回到前台」连续两拍：onDestroy 之后系统才把记录从任务里摘掉，多等一拍。
        超时照样进，最坏是拆出一个任务，和不处理时一样。 */
    static void enterAfterClose(Runnable close, final Runnable enter) {
        if (!pageBehind()) { enter.run(); return; }
        close.run();
        final Handler h = new Handler(Looper.getMainLooper());
        final long deadline = SystemClock.uptimeMillis() + LIMIT_MS;
        h.postDelayed(new Runnable() {
            private boolean settled;
            @Override public void run() {
                boolean ok = PluginPageActivity.gone() && MainActivity.inForeground;
                if ((ok && settled) || SystemClock.uptimeMillis() > deadline) { enter.run(); return; }
                settled = ok;
                h.postDelayed(this, TICK_MS);
            }
        }, TICK_MS);
    }
}
