package com.claudebridge.app;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.MeteringRectangle;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Base64;
import android.util.Range;
import android.util.Size;
import android.util.SizeF;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;

/**
 * 「扫一扫」原生相机（前端 PairScan 经 window.BridgeScan 驱动）。
 *
 * 为什么不用网页 getUserMedia：WebView 只给页面主摄的画面，变焦能力（PTZ 权限）在 WebView 里根本没有，
 * 超广角 / 长焦永远够不着。这里直接开 Camera2：后置「逻辑多摄」设 CONTROL_ZOOM_RATIO（Android 11+），
 * <1 就是超广角、拉到长焦焦段系统自己换镜头——三星等机型给第三方 app 的就是这条路。
 *
 * 画面：TextureView 垫在 WebView 底下（扫码期间 WebView 透明，网页只画取景框、镜头钮这些界面），
 * 按 object-fit:cover 铺满。解码：ImageReader 取 YUV 的 Y 平面交给 ZXing（QR），轮流裁「取景框外扩」与整帧。
 * 结果、首帧、镜头清单经 window.__bridgeScan(事件) 回给网页。所有相机操作都在 cam 线程上做。
 */
final class ScanCamera implements TextureView.SurfaceTextureListener {
    private final Activity act;
    private final WebView web;
    private final WebBackdrop backdrop;
    private final CameraManager cm;
    private TextureView tv;
    private HandlerThread camT, decT;
    private Handler cam, dec;

    private CameraDevice device;
    private CameraCaptureSession session;
    private CaptureRequest.Builder req;
    private ImageReader reader;
    private Surface previewSurface;

    private String camId = "", mainId = "";
    private CameraCharacteristics ch;
    private Size size;
    private int sensorOri = 90;
    private Rect active;
    private boolean ratio, hasFlash, afContinuous;
    private float zmin = 1, zmax = 1, maxDigital = 1, zoom = 1;
    private boolean torch;
    private int afToken;
    private JSONArray lensesJson;

    private volatile boolean want, busy, hold, frameSent;
    private volatile float[] roi;               // 取景框（网页视口归一化坐标 u0,v0,u1,v1）
    private volatile int viewW, viewH;
    private byte[] ybuf;
    private int yStride, yW, yH, tick;
    private final QRCodeReader qr = new QRCodeReader();
    private final Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);

    ScanCamera(Activity act, WebView web, WebBackdrop backdrop) {
        this.act = act;
        this.web = web;
        this.backdrop = backdrop;
        this.cm = (CameraManager) act.getSystemService(Activity.CAMERA_SERVICE);
        hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
        hints.put(DecodeHintType.CHARACTER_SET, "UTF-8");
    }

    boolean running() { return want; }

    // —— 给网页的事件 ——
    private void emit(JSONObject o) {
        final String js = "try{window.__bridgeScan&&window.__bridgeScan(" + o.toString() + ")}catch(e){}";
        web.post(() -> web.evaluateJavascript(js, null));
    }
    private void emitType(String type, String k, Object v) {
        try { JSONObject o = new JSONObject(); o.put("type", type); if (k != null) o.put(k, v); emit(o); } catch (Exception ignored) {}
    }

    private void ensureThreads() {
        if (camT == null) { camT = new HandlerThread("bridge-scan-cam"); camT.start(); cam = new Handler(camT.getLooper()); }
        if (decT == null) { decT = new HandlerThread("bridge-scan-dec"); decT.start(); dec = new Handler(decT.getLooper()); }
    }

    // —— 网页调用（JS 桥线程）——
    void start(final String wantCam) {
        ensureThreads();
        want = true; hold = false;
        act.runOnUiThread(() -> {
            if (tv == null) {
                tv = new TextureView(act);
                tv.setSurfaceTextureListener(this);
                // 壁纸的 SurfaceView 会在窗口上打洞，预览必须排在它之后、网页取景框之前。
                ViewGroup parent = (ViewGroup) web.getParent();
                parent.addView(tv, parent.indexOfChild(web),
                        new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            }
            tv.setVisibility(View.VISIBLE);
            backdrop.setCameraVisible(true);
            if (tv.isAvailable()) {
                viewW = tv.getWidth(); viewH = tv.getHeight();
                final String id = wantCam;
                cam.post(() -> open(id));
            } else pendingCam = wantCam;
        });
    }
    private volatile String pendingCam = null;

    void stop() {
        want = false;
        if (cam != null) cam.post(this::closeInternal);
        act.runOnUiThread(() -> {
            if (tv != null) tv.setVisibility(View.GONE);
            backdrop.setCameraVisible(false);
        });
    }

    /** 换另一颗相机（单独暴露的超广角 / 长焦）：先给网页一张当前画面垫着做过渡 */
    void useCam(final String id) {
        if (!want || cam == null) return;
        act.runOnUiThread(() -> {
            String j = snapshot(360);
            if (j != null) emitType("shot", "jpeg", j);
            cam.post(() -> open(id));
        });
    }

    private volatile float zoomPending = -1;
    void zoom(float local) {
        if (cam == null) return;
        boolean idle = zoomPending < 0;
        zoomPending = local;
        if (idle) cam.post(() -> { float z = zoomPending; zoomPending = -1; if (z > 0) applyZoom(z); });
    }

    void setRoi(float u0, float v0, float u1, float v1) { roi = new float[]{ u0, v0, u1, v1 }; }

    void torch(final boolean on) { if (cam != null) cam.post(() -> { torch = on && hasFlash; repeat(); }); }

    /** 扫到的码前端不认（不是登录码 / 配对码）：继续扫 */
    void again() { hold = false; }

    void focus(final float u, final float v) { if (cam != null) cam.post(() -> doFocus(u, v)); }

    void pause() { if (want && cam != null) cam.post(this::closeInternal); }
    void resume() {
        if (!want || cam == null) return;
        act.runOnUiThread(() -> {
            if (tv != null && tv.isAvailable()) { final String id = camId; cam.post(() -> open(id)); }
            else pendingCam = camId;
        });
    }
    void destroy() {
        want = false;
        if (cam != null) cam.post(this::closeInternal);
        if (camT != null) camT.quitSafely();
        if (decT != null) decT.quitSafely();
        camT = null; decT = null;
    }

    // —— TextureView ——
    @Override public void onSurfaceTextureAvailable(SurfaceTexture st, int w, int h) {
        viewW = w; viewH = h;
        String id = pendingCam; pendingCam = null;
        if (want && id != null && cam != null) cam.post(() -> open(id));
    }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture st, int w, int h) { viewW = w; viewH = h; configureTransform(); }
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture st) { if (cam != null) cam.post(this::closeInternal); return true; }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture st) {
        if (!frameSent && want && device != null) { frameSent = true; emitType("frame", null, null); }
    }

    // —— 镜头清单：后置各相机的等效焦距、变焦比范围、逻辑多摄背后的物理镜头 ——
    private static double eqOf(CameraCharacteristics c) {
        float[] fl = c.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS);
        SizeF ss = c.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE);
        if (fl == null || fl.length == 0 || ss == null) return 0;
        double diag = Math.hypot(ss.getWidth(), ss.getHeight());
        return diag > 0 ? fl[0] * 43.27 / diag : 0;
    }
    private static float[] zrOf(CameraCharacteristics c) {
        if (Build.VERSION.SDK_INT >= 30) {
            Range<Float> r = c.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
            if (r != null) return new float[]{ r.getLower(), r.getUpper() };
        }
        return null;
    }
    private static boolean isBack(CameraCharacteristics c) {
        Integer f = c.get(CameraCharacteristics.LENS_FACING);
        return f != null && f == CameraCharacteristics.LENS_FACING_BACK;
    }
    private static double niceTele(double r) {
        double h = Math.round(r * 2) / 2.0;
        return Math.abs(h - Math.round(h)) < 0.01 ? Math.round(h) : h;
    }

    private void buildLenses() throws Exception {
        if (lensesJson != null) return;
        String[] ids = cm.getCameraIdList();
        List<String> backs = new ArrayList<>();
        for (String id : ids) { try { if (isBack(cm.getCameraCharacteristics(id))) backs.add(id); } catch (Exception ignored) {} }
        if (backs.isEmpty()) { for (String id : ids) backs.add(id); }
        // 主摄＝变焦比下限最低的那颗后置（逻辑多摄，能下探到超广角）；一样就取列表里第一颗（通常是 "0"）
        String best = backs.get(0); float bestMin = 99;
        for (String id : backs) {
            float[] zr = zrOf(cm.getCameraCharacteristics(id));
            float mn = zr == null ? 1 : zr[0];
            if (mn < bestMin - 0.01f) { bestMin = mn; best = id; }
        }
        mainId = best;
        CameraCharacteristics mc = cm.getCameraCharacteristics(mainId);
        double mainEq = eqOf(mc);
        float[] mzr = zrOf(mc);
        List<double[]> tiers = new ArrayList<>();          // [z, base]
        List<String> tierCam = new ArrayList<>();
        tiers.add(new double[]{ 1, 1 }); tierCam.add(mainId);
        if (mzr != null && mzr[1] > mzr[0]) {
            if (mzr[0] < 0.95f) { tiers.add(new double[]{ Math.round(mzr[0] * 10) / 10.0, 1 }); tierCam.add(mainId); }
            boolean tele = false;
            if (mainEq > 0 && Build.VERSION.SDK_INT >= 28) {
                for (String pid : mc.getPhysicalCameraIds()) {
                    try {
                        double r = eqOf(cm.getCameraCharacteristics(pid)) / mainEq;
                        if (r >= 1.6 && r <= mzr[1] + 0.01) { tiers.add(new double[]{ niceTele(r), 1 }); tierCam.add(mainId); tele = true; }
                    } catch (Exception ignored) {}
                }
            }
            if (!tele && mzr[1] >= 2) { tiers.add(new double[]{ 2, 1 }); tierCam.add(mainId); }
        }
        // 单独暴露的超广角 / 长焦：等效焦距对得上才认（微距、景深镜头不当成一档）
        if (mainEq > 0) {
            for (String id : backs) {
                if (id.equals(mainId)) continue;
                double r = eqOf(cm.getCameraCharacteristics(id)) / mainEq;
                if (r < 0.4 || (r > 0.92 && r < 1.6) || r > 12) continue;
                boolean dup = false;
                for (double[] t : tiers) if (Math.abs(t[0] - r) / r < 0.15) dup = true;
                if (dup) continue;
                double z = r >= 1 ? niceTele(r) : Math.round(r * 10) / 10.0;
                tiers.add(new double[]{ z, r }); tierCam.add(id);
            }
        }
        if (mzr == null) {  // Android 10 及以下：只有裁切数字变焦
            Float md = mc.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM);
            boolean has2 = false;
            for (double[] t : tiers) if (t[0] >= 1.8) has2 = true;
            if (!has2 && md != null && md >= 2) { tiers.add(new double[]{ 2, 1 }); tierCam.add(mainId); }
        }
        JSONArray a = new JSONArray();
        for (int i = 0; i < tiers.size(); i++) {
            JSONObject o = new JSONObject();
            o.put("z", tiers.get(i)[0]); o.put("base", tiers.get(i)[1]); o.put("cam", tierCam.get(i));
            a.put(o);
        }
        lensesJson = a;
    }

    // —— 开相机 ——
    private void open(String wantId) {
        closeInternal();
        if (!want) return;
        try {
            buildLenses();
            camId = wantId == null || wantId.isEmpty() ? mainId : wantId;
            try { ch = cm.getCameraCharacteristics(camId); } catch (Exception e) { camId = mainId; ch = cm.getCameraCharacteristics(camId); }
            Integer so = ch.get(CameraCharacteristics.SENSOR_ORIENTATION);
            sensorOri = so == null ? 90 : so;
            active = ch.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
            float[] zr = zrOf(ch);
            ratio = zr != null && zr[1] > zr[0];
            zmin = ratio ? zr[0] : 1;
            zmax = ratio ? zr[1] : 1;
            Float md = ch.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM);
            maxDigital = md == null ? 1 : md;
            if (!ratio) zmax = Math.max(1, Math.min(maxDigital, 8));
            Boolean fl = ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
            hasFlash = fl != null && fl;
            int[] afm = ch.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES);
            afContinuous = false;
            if (afm != null) for (int m : afm) if (m == CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE) afContinuous = true;
            zoom = 1; torch = false;

            StreamConfigurationMap map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            size = pick(map.getOutputSizes(SurfaceTexture.class));
            Size ys = pickNear(map.getOutputSizes(ImageFormat.YUV_420_888), size);
            reader = ImageReader.newInstance(ys.getWidth(), ys.getHeight(), ImageFormat.YUV_420_888, 3);
            reader.setOnImageAvailableListener(this::onImage, cam);

            final CountDownLatchLite ready = new CountDownLatchLite();
            act.runOnUiThread(() -> {
                try {
                    SurfaceTexture st = tv == null ? null : tv.getSurfaceTexture();
                    if (st != null) { st.setDefaultBufferSize(size.getWidth(), size.getHeight()); previewSurface = new Surface(st); }
                    configureTransform();
                } catch (Exception ignored) {}
                ready.done();
            });
            ready.await(1500);
            if (previewSurface == null || !want) { closeInternal(); return; }

            cm.openCamera(camId, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice d) {
                    if (!want) { d.close(); return; }
                    device = d;
                    createSession();
                }
                @Override public void onDisconnected(CameraDevice d) { d.close(); if (device == d) device = null; if (want) emitType("error", "code", "busy"); }
                @Override public void onError(CameraDevice d, int error) {
                    d.close(); if (device == d) device = null;
                    if (want) emitType("error", "code", error == ERROR_CAMERA_IN_USE || error == ERROR_MAX_CAMERAS_IN_USE ? "busy" : "open");
                }
            }, cam);
        } catch (SecurityException e) {
            emitType("error", "code", "denied");
        } catch (Exception e) {
            emitType("error", "code", "open");
        }
    }

    @SuppressWarnings("deprecation")
    private void createSession() {
        try {
            List<Surface> outs = Arrays.asList(previewSurface, reader.getSurface());
            device.createCaptureSession(outs, new CameraCaptureSession.StateCallback() {
                @Override public void onConfigured(CameraCaptureSession s) {
                    if (device == null || !want) { s.close(); return; }
                    session = s;
                    try {
                        req = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                        req.addTarget(previewSurface);
                        req.addTarget(reader.getSurface());
                        req.set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_AUTO);
                        req.set(CaptureRequest.CONTROL_AF_MODE, afContinuous ? CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE : CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO);
                        req.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON);
                        applyZoomToReq();
                        repeat();
                    } catch (Exception e) { emitType("error", "code", "open"); return; }
                    sendReady();
                }
                @Override public void onConfigureFailed(CameraCaptureSession s) { emitType("error", "code", "open"); }
            }, cam);
        } catch (Exception e) { emitType("error", "code", "open"); }
    }

    private void sendReady() {
        try {
            JSONObject o = new JSONObject();
            o.put("type", "ready");
            o.put("cam", camId);
            o.put("main", mainId);
            o.put("zr", new JSONArray().put(zmin).put(zmax));
            o.put("ratio", ratio);
            o.put("torch", hasFlash);
            Integer maf = ch.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF);
            o.put("focus", maf != null && maf > 0);
            o.put("lenses", lensesJson);
            o.put("size", size.getWidth() + "x" + size.getHeight());
            emit(o);
        } catch (Exception ignored) {}
    }

    private void repeat() {
        if (session == null || req == null) return;
        try {
            req.set(CaptureRequest.FLASH_MODE, torch ? CameraMetadata.FLASH_MODE_TORCH : CameraMetadata.FLASH_MODE_OFF);
            session.setRepeatingRequest(req.build(), null, cam);
        } catch (Exception ignored) {}
    }

    private void applyZoom(float local) {
        zoom = Math.max(zmin, Math.min(zmax, local));
        applyZoomToReq();
        repeat();
    }
    private void applyZoomToReq() {
        if (req == null) return;
        if (ratio && Build.VERSION.SDK_INT >= 30) req.set(CaptureRequest.CONTROL_ZOOM_RATIO, zoom);
        else if (active != null) req.set(CaptureRequest.SCALER_CROP_REGION, cropFor(zoom));
    }
    private Rect cropFor(float z) {
        int cw = Math.round(active.width() / Math.max(1f, z)), chh = Math.round(active.height() / Math.max(1f, z));
        int l = active.left + (active.width() - cw) / 2, t = active.top + (active.height() - chh) / 2;
        return new Rect(l, t, l + cw, t + chh);
    }

    // 点按对焦：视口点 → 画面坐标 → 3A 区域（用 CONTROL_ZOOM_RATIO 时坐标相对变焦后的视野、按 active array 尺寸；裁切变焦时相对裁切框）
    private void doFocus(float u, float v) {
        if (session == null || req == null || active == null) return;
        Integer maf = ch.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF);
        if (maf == null || maf <= 0) return;
        float[] p = viewToImage(u, v);
        if (p == null) return;
        float nx = p[0] / yW, ny = p[1] / yH;
        Rect base = ratio ? new Rect(0, 0, active.width(), active.height()) : cropFor(zoom);
        int cx = base.left + Math.round(nx * base.width()), cy = base.top + Math.round(ny * base.height());
        int hw = Math.max(40, base.width() / 12), hh = Math.max(40, base.height() / 12);
        Rect r = new Rect(Math.max(base.left, cx - hw), Math.max(base.top, cy - hh), Math.min(base.right - 1, cx + hw), Math.min(base.bottom - 1, cy + hh));
        MeteringRectangle[] mr = { new MeteringRectangle(r, MeteringRectangle.METERING_WEIGHT_MAX - 1) };
        try {
            req.set(CaptureRequest.CONTROL_AF_REGIONS, mr);
            Integer mae = ch.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AE);
            if (mae != null && mae > 0) req.set(CaptureRequest.CONTROL_AE_REGIONS, mr);
            req.set(CaptureRequest.CONTROL_AF_MODE, CameraMetadata.CONTROL_AF_MODE_AUTO);
            req.set(CaptureRequest.CONTROL_AF_TRIGGER, CameraMetadata.CONTROL_AF_TRIGGER_START);
            session.capture(req.build(), null, cam);
            req.set(CaptureRequest.CONTROL_AF_TRIGGER, CameraMetadata.CONTROL_AF_TRIGGER_IDLE);
            repeat();
        } catch (Exception ignored) {}
        final int tok = ++afToken;
        cam.postDelayed(() -> {
            if (tok != afToken || req == null || session == null) return;
            try {
                req.set(CaptureRequest.CONTROL_AF_REGIONS, null);
                req.set(CaptureRequest.CONTROL_AE_REGIONS, null);
                req.set(CaptureRequest.CONTROL_AF_TRIGGER, CameraMetadata.CONTROL_AF_TRIGGER_CANCEL);
                session.capture(req.build(), null, cam);
                req.set(CaptureRequest.CONTROL_AF_TRIGGER, CameraMetadata.CONTROL_AF_TRIGGER_IDLE);
                req.set(CaptureRequest.CONTROL_AF_MODE, afContinuous ? CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE : CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO);
                repeat();
            } catch (Exception ignored) {}
        }, 3200);
    }

    private void closeInternal() {
        frameSent = false;
        try { if (session != null) session.close(); } catch (Exception ignored) {}
        try { if (device != null) device.close(); } catch (Exception ignored) {}
        try { if (reader != null) reader.close(); } catch (Exception ignored) {}
        try { if (previewSurface != null) previewSurface.release(); } catch (Exception ignored) {}
        session = null; device = null; reader = null; req = null; previewSurface = null;
    }

    // —— 尺寸：预览 ≤1920×1080、优先 16:9；解码流取与之最接近的 YUV 尺寸 ——
    private static Size pick(Size[] sizes) {
        Size best = null, any = null;
        for (Size s : sizes) {
            long px = (long) s.getWidth() * s.getHeight();
            if (s.getWidth() > 1920 || s.getHeight() > 1080) continue;
            if (any == null || px > (long) any.getWidth() * any.getHeight()) any = s;
            if (Math.abs((double) s.getWidth() / s.getHeight() - 16.0 / 9) < 0.02 && (best == null || px > (long) best.getWidth() * best.getHeight())) best = s;
        }
        if (best != null) return best;
        if (any != null) return any;
        return sizes[0];
    }
    private static Size pickNear(Size[] sizes, Size want) {
        Size best = null; double bd = 1e18;
        for (Size s : sizes) {
            if (s.getWidth() > 1920 || s.getHeight() > 1080) continue;
            double d = Math.abs((double) s.getWidth() / s.getHeight() - (double) want.getWidth() / want.getHeight()) * 1e7
                    + Math.abs((long) s.getWidth() * s.getHeight() - (long) want.getWidth() * want.getHeight());
            if (d < bd) { bd = d; best = s; }
        }
        return best != null ? best : sizes[0];
    }

    private int displayDeg() {
        int r = act.getWindowManager().getDefaultDisplay().getRotation();
        return r == Surface.ROTATION_90 ? 90 : r == Surface.ROTATION_180 ? 180 : r == Surface.ROTATION_270 ? 270 : 0;
    }
    private int totalRot() { return (sensorOri - displayDeg() + 360) % 360; }

    // 预览铺满（cover）：TextureView 默认把（已按传感器方向转好的）画面拉伸到视图大小，这里修成等比放大裁边
    private void configureTransform() {
        if (tv == null || size == null) return;
        act.runOnUiThread(() -> {
            if (tv == null || size == null) return;
            int vw = tv.getWidth(), vh = tv.getHeight();
            if (vw == 0 || vh == 0) return;
            int rot = act.getWindowManager().getDefaultDisplay().getRotation();
            Matrix m = new Matrix();
            float cx = vw / 2f, cy = vh / 2f;
            if (rot == Surface.ROTATION_90 || rot == Surface.ROTATION_270) {
                RectF viewRect = new RectF(0, 0, vw, vh);
                RectF buf = new RectF(0, 0, size.getHeight(), size.getWidth());
                buf.offset(cx - buf.centerX(), cy - buf.centerY());
                m.setRectToRect(viewRect, buf, Matrix.ScaleToFit.FILL);
                float s = Math.max((float) vh / size.getHeight(), (float) vw / size.getWidth());
                m.postScale(s, s, cx, cy);
                m.postRotate(90 * (rot - 2), cx, cy);
            } else {
                boolean swap = sensorOri == 90 || sensorOri == 270;
                float rw = swap ? size.getHeight() : size.getWidth(), rh = swap ? size.getWidth() : size.getHeight();
                float s = Math.max(vw / rw, vh / rh);
                m.setScale(rw * s / vw, rh * s / vh, cx, cy);
                if (rot == Surface.ROTATION_180) m.postRotate(180, cx, cy);
            }
            tv.setTransform(m);
        });
    }

    /** 视口归一化坐标 → 解码帧（传感器方向、未旋转）里的像素坐标。按 cover 铺满 + 画面旋转反推。 */
    private float[] viewToImage(float u, float v) {
        int W = viewW, H = viewH, wi = yW, hi = yH;
        if (W <= 0 || H <= 0 || wi <= 0 || hi <= 0) return null;
        int rot = totalRot();
        boolean swap = rot == 90 || rot == 270;
        float rw = swap ? hi : wi, rh = swap ? wi : hi;
        float s = Math.max(W / rw, H / rh);
        float rx = rw / 2 + (u * W - W / 2f) / s, ry = rh / 2 + (v * H - H / 2f) / s;
        float x, y;
        switch (rot) {
            case 90: x = ry; y = hi - rx; break;
            case 180: x = wi - rx; y = hi - ry; break;
            case 270: x = wi - ry; y = rx; break;
            default: x = rx; y = ry;
        }
        return new float[]{ x, y };
    }

    // —— 解码 ——
    private void onImage(ImageReader r) {
        Image img = null;
        try { img = r.acquireLatestImage(); } catch (Exception ignored) {}
        if (img == null) return;
        try {
            if (busy || hold || !want) return;
            Image.Plane p = img.getPlanes()[0];
            ByteBuffer b = p.getBuffer();
            int rs = p.getRowStride(), h = img.getHeight();
            int need = rs * h;
            if (ybuf == null || ybuf.length < need) ybuf = new byte[need];
            int n = Math.min(b.remaining(), need);
            b.get(ybuf, 0, n);
            if (n < need) Arrays.fill(ybuf, n, need, (byte) 0);
            yStride = rs; yW = img.getWidth(); yH = h;
            busy = true;
        } catch (Exception e) {
            return;
        } finally {
            try { img.close(); } catch (Exception ignored) {}
        }
        dec.post(this::decode);
    }

    private void decode() {
        String text = null;
        try {
            int l = 0, t = 0, w = yW, h = yH;
            float[] ro = roi;
            if (ro != null && (tick++ % 2) == 0) {
                float pu = (ro[2] - ro[0]) * 0.3f, pv = (ro[3] - ro[1]) * 0.3f;
                float[] a = viewToImage(ro[0] - pu, ro[1] - pv), c = viewToImage(ro[2] + pu, ro[3] + pv);
                if (a != null && c != null) {
                    int x0 = (int) Math.max(0, Math.min(a[0], c[0])), y0 = (int) Math.max(0, Math.min(a[1], c[1]));
                    int x1 = (int) Math.min(yW, Math.max(a[0], c[0])), y1 = (int) Math.min(yH, Math.max(a[1], c[1]));
                    if (x1 - x0 > 32 && y1 - y0 > 32) { l = x0; t = y0; w = x1 - x0; h = y1 - y0; }
                }
            }
            PlanarYUVLuminanceSource src = new PlanarYUVLuminanceSource(ybuf, yStride, yH, l, t, w, h, false);
            Result res = qr.decode(new BinaryBitmap(new HybridBinarizer(src)), hints);
            if (res != null) text = res.getText();
        } catch (Throwable ignored) {
        } finally {
            qr.reset();
        }
        if (text != null && want && !hold) {
            hold = true;
            final String txt = text;
            act.runOnUiThread(() -> {
                try {
                    JSONObject o = new JSONObject();
                    o.put("type", "result");
                    o.put("text", txt);
                    String j = snapshot(900);
                    if (j != null) o.put("jpeg", j);
                    emit(o);
                } catch (Exception ignored) {}
            });
        }
        busy = false;
    }

    /** 当前画面（含铺满变换）缩到长边 maxSide 的 JPEG dataURL；UI 线程调 */
    private String snapshot(int maxSide) {
        try {
            if (tv == null || !tv.isAvailable()) return null;
            int vw = tv.getWidth(), vh = tv.getHeight();
            float s = Math.min(1f, (float) maxSide / Math.max(vw, vh));
            Bitmap bm = tv.getBitmap(Math.max(1, Math.round(vw * s)), Math.max(1, Math.round(vh * s)));
            if (bm == null) return null;
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            bm.compress(Bitmap.CompressFormat.JPEG, 82, bo);
            bm.recycle();
            return "data:image/jpeg;base64," + Base64.encodeToString(bo.toByteArray(), Base64.NO_WRAP);
        } catch (Exception e) { return null; }
    }

    /** 极简闩：cam 线程等 UI 线程把预览 Surface 备好（不引 java.util.concurrent 的超时语义麻烦） */
    private static final class CountDownLatchLite {
        private boolean d;
        synchronized void done() { d = true; notifyAll(); }
        synchronized void await(long ms) {
            long end = System.currentTimeMillis() + ms;
            while (!d) { long left = end - System.currentTimeMillis(); if (left <= 0) return; try { wait(left); } catch (InterruptedException e) { return; } }
        }
    }
}
