package com.claudebridge.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Settings;

import java.util.UUID;

/**
 * 这台手机在 bridge 里的身份（手机操控 v2，多设备）。
 *
 * 同一账号可以有好几台手机同时开着「手机操控」。PC 按设备分队列下发命令，所以每台手机要有一个
 * 稳定的 id：首次生成随机串存进 SharedPreferences("bridge")，之后不变（重装 app 才会换——那时旧 id
 * 自然离线，不影响）。所有发往 PC 的请求都带上它：
 *   · 操控长轮询 / 回传 / 事件：?device=<id>（外加名字、机型、系统版本、apk 版本、就绪位）；
 *   · WebView 的 UA 末尾挂「BridgeDevice/<id>」、原生胶囊的 /api/chat 带 X-Bridge-Device 头——
 *     PC 据此知道「这轮对话是从哪台手机发起的」，手机操控默认就操作它。
 */
final class DeviceIdentity {
    private static final String SP = "bridge";
    private static final String KEY = "deviceId";
    private static volatile String cached;

    private DeviceIdentity() {}

    static String id(Context ctx) {
        String c = cached;
        if (c != null) return c;
        synchronized (DeviceIdentity.class) {
            if (cached != null) return cached;
            SharedPreferences sp = ctx.getApplicationContext().getSharedPreferences(SP, Context.MODE_PRIVATE);
            String v = sp.getString(KEY, null);
            if (v == null || !v.matches("[A-Za-z0-9_-]{6,64}")) {
                v = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
                sp.edit().putString(KEY, v).apply();
            }
            cached = v;
            return v;
        }
    }

    /** 用户在系统里给手机起的名字（「关于手机 › 设备名称」），没有就用机型号。 */
    static String name(Context ctx) {
        try {
            String n = Settings.Global.getString(ctx.getContentResolver(), "device_name");
            if (n != null && !n.trim().isEmpty()) return n.trim();
        } catch (Exception ignored) {}
        try {
            String n = Settings.Secure.getString(ctx.getContentResolver(), "bluetooth_name");
            if (n != null && !n.trim().isEmpty()) return n.trim();
        } catch (Exception ignored) {}
        return Build.MODEL;
    }

    static String model() { return Build.MODEL; }
}
