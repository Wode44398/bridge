package com.claudebridge.app;

import android.graphics.Color;

public final class WebBackdropTest {
    private static final int BASE = 0xFF0F0E0C;
    private static int color;

    private static void expect(int expected, String step) {
        if (color != expected) throw new AssertionError(step + ": " + Integer.toHexString(color));
    }

    public static void main(String[] args) {
        WebBackdrop bg = new WebBackdrop(c -> color = c, BASE);
        expect(BASE, "启动");
        bg.setWallpaperReady(true);
        bg.setCameraVisible(true);
        bg.setCameraVisible(false);
        expect(Color.TRANSPARENT, "关闭扫码后仍显示壁纸");
        bg.setCameraVisible(false);
        expect(Color.TRANSPARENT, "未获得相机权限时退出");

        bg.setCameraVisible(true);
        bg.setWallpaperReady(false);
        expect(Color.TRANSPARENT, "壁纸退出不能遮挡取景");
        bg.setCameraVisible(false);
        expect(BASE, "两层均退出");

        bg.setCameraVisible(true);
        expect(Color.TRANSPARENT, "未启用原生壁纸时取景");
        bg.setWallpaperReady(true);
        bg.setCameraVisible(false);
        expect(Color.TRANSPARENT, "取景期间壁纸首帧到达");
        bg.setWallpaperReady(false);
        expect(BASE, "壁纸最后退出");
    }
}
