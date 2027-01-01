package com.claudebridge.app;

import android.graphics.Color;

import java.util.function.IntConsumer;

/** 相机和壁纸共用透明的 WebView。两层可以先后开关，任一层退出时都不能把另一层盖住。只在 UI 线程调用。 */
public final class WebBackdrop {
    private final IntConsumer setColor;
    private final int baseColor;
    private boolean cameraVisible, wallpaperReady;

    WebBackdrop(IntConsumer setColor, int baseColor) {
        this.setColor = setColor;
        this.baseColor = baseColor;
        apply();
    }

    void setCameraVisible(boolean visible) {
        cameraVisible = visible;
        apply();
    }

    public void setWallpaperReady(boolean ready) {
        wallpaperReady = ready;
        apply();
    }

    private void apply() {
        setColor.accept(cameraVisible || wallpaperReady ? Color.TRANSPARENT : baseColor);
    }
}
