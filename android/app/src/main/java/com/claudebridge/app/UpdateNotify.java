package com.claudebridge.app;

import android.app.Activity;
import android.app.Application;
import android.app.DownloadManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.os.Build;
import android.os.Bundle;

import java.util.Calendar;

/**
 * App 更新包下载完成时的系统通知。由系统下载服务的完成广播触发：页面退到后台会被冻住，靠网页盯着下载进度发不出来；
 * 进程已经不在时，系统也会为这条广播把它拉起来。
 *
 * 只在 App 的界面都看不见时发（看得见时有 App 内的更新卡），每天最多一条；真发出去了才记这一天。
 * 当天在更新卡上选过「稍后」的也不发。
 */
public class UpdateNotify extends BroadcastReceiver {
    static final String CH = "bridge_update";
    static final String EXTRA_OPEN = "openUpdate";
    private static final int ID = 8980;
    private static final String KEY_DAY = "upd_note_day";
    private static final String KEY_LATER = "bridge-update-later";   // 网页 lib/updatePrompt.svelte.js 写：选了「稍后」的那天，年-月-日不补零

    // 看得见的界面数。不用 MainActivity.inForeground：插件页盖在上面、分屏时焦点在另一边，它都是 false
    private static int visible = 0;
    private static boolean tracking = false;
    /** MainActivity.onCreate 调（界面线程）。 */
    static void track(Application app) {
        if (tracking) return;
        tracking = true;
        app.registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
            @Override public void onActivityStarted(Activity a) { visible++; }
            @Override public void onActivityStopped(Activity a) { visible--; }
            @Override public void onActivityCreated(Activity a, Bundle b) {}
            @Override public void onActivityResumed(Activity a) {}
            @Override public void onActivityPaused(Activity a) {}
            @Override public void onActivitySaveInstanceState(Activity a, Bundle b) {}
            @Override public void onActivityDestroyed(Activity a) {}
        });
    }

    @Override
    public void onReceive(Context c, Intent it) {
        if (it == null || !DownloadManager.ACTION_DOWNLOAD_COMPLETE.equals(it.getAction())) return;
        try {
            // 接收器必须对外（发送方是系统下载服务），广播里的编号不可信：只认自己记着的那个下载任务，状态也向系统核实
            SharedPreferences sp = c.getSharedPreferences("bridge", Context.MODE_PRIVATE);
            long id = it.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
            if (id < 0 || id != sp.getLong("upd_id", -1)) return;
            int code = sp.getInt("upd_code", 0);
            if (visible > 0 || code <= installedCode(c) || !succeeded(c, id)) return;
            int today = today();
            if (sp.getInt(KEY_DAY, 0) == today || laterToday(sp)) return;
            if (post(c)) sp.edit().putInt(KEY_DAY, today).apply();
        } catch (Exception ignored) {}
    }

    private static int today() {
        Calendar d = Calendar.getInstance();
        return d.get(Calendar.YEAR) * 1000 + d.get(Calendar.DAY_OF_YEAR);
    }

    private static boolean laterToday(SharedPreferences sp) {
        Calendar d = Calendar.getInstance();
        return (d.get(Calendar.YEAR) + "-" + (d.get(Calendar.MONTH) + 1) + "-" + d.get(Calendar.DAY_OF_MONTH)).equals(sp.getString(KEY_LATER, ""));
    }

    private static int installedCode(Context c) throws Exception {
        return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionCode;
    }

    private static boolean succeeded(Context c, long id) {
        DownloadManager dm = (DownloadManager) c.getSystemService(Context.DOWNLOAD_SERVICE);
        try (Cursor q = dm.query(new DownloadManager.Query().setFilterById(id))) {
            return q != null && q.moveToFirst()
                    && q.getInt(q.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS)) == DownloadManager.STATUS_SUCCESSFUL;
        }
    }

    /** 通道（幂等，换语言后再调一次刷新名称）：横幅、铃声、振动都跟系统走，用户可在系统设置里单独关。 */
    static void ensureChannel(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        NotificationChannel ch = new NotificationChannel(CH, L.t(c, "App 更新", "App updates"), NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription(L.t(c, "新版本下载完成时发送通知，每天最多一条。", "Notifies you when a new version has been downloaded, at most once a day."));
        ch.enableVibration(true);
        nm.createNotificationChannel(ch);
    }

    /** 返回 true = 系统确实会显示它（通知权限、通道都没被关掉）。 */
    private static boolean post(Context c) {
        ensureChannel(c);
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (!nm.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CH).getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        Intent open = new Intent(c, MainActivity.class).putExtra(EXTRA_OPEN, true)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(c, ID, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, CH) : new Notification.Builder(c);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
                .setContentTitle(L.t(c, "新版本已下载", "Update downloaded"))
                .setContentText(L.t(c, "点按查看并安装", "Tap to review and install"))
                .setContentIntent(pi).setAutoCancel(true);
        nm.notify(ID, b.build());
        return true;
    }

    static void clear(Context c) {
        try { ((NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE)).cancel(ID); } catch (Exception ignored) {}
    }
}
