package com.claudebridge.app;

import android.content.ContentResolver;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.graphics.Point;
import android.media.ExifInterface;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.util.Log;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 手机本地媒体的衍生图（/__localfile 的 &thumb=&lt;档&gt;、HEIC 原分辨率转 JPEG、&region= 原图区域块）与 EXIF 信息。
 *
 * 档位（tier）：
 *   1       320  列表图标 / 查看器 blur 底（与列表同一 URL，命中同一份内存缓存）
 *   grid    512  宫格
 *   preview 1600 查看器默认大图（长宽比 ≥2.5:1 的长图 / 全景放宽到长边 4096，长截图才看得清字）
 *   poster  1080 视频海报
 *   max     原图像素 ≤16.7MP 的上限档：「原图加载」关着时放大先升到这一档（前端显式 &thumb=max）；
 *           原图请求绝不悄悄落到这里——开关开着就是真原图，WebView 真解不了时前端才退 max 档并明说
 *   full    HEIC/HEIF 原图按原分辨率转 JPEG（&as=jpeg，不降采样；内存不够解不出就失败，不悄悄缩）
 * 区域块（&region=x,y,w,h&w=目标宽，坐标按显示方向）：BitmapRegionDecoder 只解那一块，放大超过 max 档分辨率时前端按可视区拼块。
 *
 * 解码一律「先 inSampleSize 采样到不小于目标、再一次矩阵精确缩放 + 按 EXIF 转正」，绝不整解大图；
 * 产物落 cacheDir/localthumbs（键 = sha1(根/路径|size|mtime|档|v2)，文件变了键自然换），总量 LRU 300MB。
 * 不透明图出 JPEG，带透明的出 WebP。HEIC/HEIF 在 Android 9+ 用 ImageDecoder（它自己按 EXIF 转正）。
 */
final class LocalMedia {
    static final String TAG = "BridgeLocal";
    private LocalMedia() {}

    /** 超过这个像素数的原图不交给 WebView 原样解码（4096²≈16.7MP，约 64MB 位图）。 */
    static final long SAFE_PIXELS = 4096L * 4096L;
    private static final long CACHE_MAX = 300L * 1024 * 1024, CACHE_LOW = 250L * 1024 * 1024;

    static final Set<String> IMG_EXT = new HashSet<>(Arrays.asList(
            "png", "jpg", "jpeg", "webp", "bmp", "gif", "heic", "heif", "avif"));
    static final Set<String> VID_EXT = new HashSet<>(Arrays.asList(
            "mp4", "webm", "mov", "m4v", "mkv", "avi", "3gp"));
    /** 原图不大于目标档时直接回原字节（不重编码）：WebView 自己能解、且不是动图。jpg 的 EXIF 方向 WebView 会自己转。 */
    static final Set<String> PASS_EXT = new HashSet<>(Arrays.asList("png", "jpg", "jpeg", "webp"));

    static boolean isHeif(String ext) { return "heic".equals(ext) || "heif".equals(ext); }

    /** 源文件：整机 File 或 SAF 文档 Uri 二选一。 */
    static final class Src {
        final File file; final Uri uri; final ContentResolver cr;
        Src(File file, Uri uri, ContentResolver cr) { this.file = file; this.uri = uri; this.cr = cr; }
        InputStream open() throws IOException {
            if (file != null) return new FileInputStream(file);
            InputStream in = cr.openInputStream(uri);
            if (in == null) throw new IOException("no stream");
            return in;
        }
        ParcelFileDescriptor pfd() throws IOException {
            if (file != null) return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
            ParcelFileDescriptor p = cr.openFileDescriptor(uri, "r");
            if (p == null) throw new IOException("no fd");
            return p;
        }
    }

    /** size：&gt;0 长边目标；0 = max（≤16.7MP）；&lt;0 = 原分辨率（full，不缩）。 */
    static final class Tier {
        final String id; final int size; final int q;
        Tier(String id, int size, int q) { this.id = id; this.size = size; this.q = q; }
        boolean isThumb() { return "1".equals(id) || "grid".equals(id); }
    }
    private static final Tier T_1 = new Tier("1", 320, 78), T_GRID = new Tier("grid", 512, 80),
            T_PREVIEW = new Tier("preview", 1600, 85), T_POSTER = new Tier("poster", 1080, 82), T_MAX = new Tier("max", 0, 88);
    /** HEIC 原分辨率转 JPEG 专用（不经 &thumb= 暴露）。 */
    static final Tier T_FULL = new Tier("full", -1, 90);
    /** &thumb= 的值 → 档；不认识的 null（调用方 404）。 */
    static Tier tier(String id) {
        if (id == null) return null;
        switch (id) {
            case "1": return T_1;
            case "grid": return T_GRID;
            case "preview": return T_PREVIEW;
            case "poster": return T_POSTER;
            case "max": return T_MAX;
            default: return null;
        }
    }

    /** 产物 = 原图 × k（k≤1）。 */
    static double scaleFor(Tier t, int w, int h) {
        if (w <= 0 || h <= 0 || t.size < 0) return 1;
        int lo = Math.max(w, h), sh = Math.min(w, h);
        double k;
        if (t.size == 0) k = Math.sqrt(SAFE_PIXELS / ((double) w * h));
        else if ("preview".equals(t.id) && lo >= sh * 2.5) k = Math.max((double) t.size / lo, Math.min(1080.0 / sh, 4096.0 / lo));
        else k = (double) t.size / lo;
        return Math.min(1, k);
    }

    // —— 原图尺寸与方向 ——
    /** 原始像素尺寸 [w,h]（未按 EXIF 转正）；解不出 null。只读文件头。 */
    static int[] bounds(Src s) {
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        try (InputStream in = s.open()) { BitmapFactory.decodeStream(in, null, o); } catch (Exception e) { return null; }
        return o.outWidth > 0 && o.outHeight > 0 ? new int[]{ o.outWidth, o.outHeight } : null;
    }
    static ExifInterface exif(Src s) {
        try { if (s.file != null) return new ExifInterface(s.file.getAbsolutePath()); } catch (Exception ignored) {}
        ParcelFileDescriptor p = null;
        try { p = s.pfd(); return new ExifInterface(p.getFileDescriptor()); }
        catch (Exception ignored) {}
        finally { try { if (p != null) p.close(); } catch (Exception ignored) {} }
        try (InputStream in = s.open()) { return new ExifInterface(in); } catch (Exception e) { return null; }
    }
    static int orientation(Src s) {
        ExifInterface ex = exif(s);
        return ex == null ? ExifInterface.ORIENTATION_NORMAL : ex.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
    }
    static boolean swapsAxes(int o) {
        return o == ExifInterface.ORIENTATION_ROTATE_90 || o == ExifInterface.ORIENTATION_ROTATE_270
                || o == ExifInterface.ORIENTATION_TRANSPOSE || o == ExifInterface.ORIENTATION_TRANSVERSE;
    }
    static Matrix orientMatrix(int o) {
        Matrix m = new Matrix();
        switch (o) {
            case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: m.setScale(-1, 1); break;
            case ExifInterface.ORIENTATION_ROTATE_180: m.setRotate(180); break;
            case ExifInterface.ORIENTATION_FLIP_VERTICAL: m.setRotate(180); m.postScale(-1, 1); break;
            case ExifInterface.ORIENTATION_TRANSPOSE: m.setRotate(90); m.postScale(-1, 1); break;
            case ExifInterface.ORIENTATION_ROTATE_90: m.setRotate(90); break;
            case ExifInterface.ORIENTATION_TRANSVERSE: m.setRotate(-90); m.postScale(-1, 1); break;
            case ExifInterface.ORIENTATION_ROTATE_270: m.setRotate(-90); break;
            default: return null;
        }
        return m;
    }
    /** 一次 createBitmap 完成「精确缩放 + 转正」；什么都不用做就原样返回。 */
    private static Bitmap transform(Bitmap b, double k, int orient) {
        Matrix om = orientMatrix(orient);
        if (k >= 0.999 && om == null) return b;
        Matrix m = new Matrix();
        if (k < 0.999) m.setScale((float) k, (float) k);
        if (om != null) m.postConcat(om);
        Bitmap out = Bitmap.createBitmap(b, 0, 0, b.getWidth(), b.getHeight(), m, true);
        if (out != b) b.recycle();
        return out;
    }

    // —— 解码 ——
    /** 采样解码 + 精确缩放 + 转正。dimsOut 回填原图转正后的尺寸。 */
    static Bitmap decodeImage(Src s, String ext, Tier t, int[] dimsOut) throws Exception {
        if (isHeif(ext)) return Build.VERSION.SDK_INT >= 28 ? decodeHeif(s, t, dimsOut) : null;
        int[] b = bounds(s);
        if (b == null) return null;
        int o = "jpg".equals(ext) || "jpeg".equals(ext) || "webp".equals(ext) || "png".equals(ext) ? orientation(s) : ExifInterface.ORIENTATION_NORMAL;
        boolean sw = swapsAxes(o);
        dimsOut[0] = sw ? b[1] : b[0]; dimsOut[1] = sw ? b[0] : b[1];
        double k = scaleFor(t, b[0], b[1]);
        int sample = 1;
        if (t.size < 0) {
            // 原分辨率档：不采样；内存不够就失败（前端退 max 档并明说「原图过大」），绝不悄悄降采样
            Bitmap bm;
            try { bm = decodeSampled(s, 1); } catch (OutOfMemoryError oom) { Log.w(TAG, "full decode OOM " + b[0] + "x" + b[1]); return null; }
            if (bm == null) return null;
            try { return transform(bm, 1, o); }
            catch (OutOfMemoryError oom) { Log.w(TAG, "full transform OOM " + b[0] + "x" + b[1]); bm.recycle(); return null; }
        }
        if (t.size == 0) {
            // max 档（目标 ≤16.7MP）：采样后的解码结果不超过目标的 2 倍即可，允许取到让结果略小于目标的那个 2 的幂——
            // 48MP（8000×6000）按 sample=1 整解要 192MB + 缩放 67MB，取 2 解出 12MP 只要 48MB；20MP 仍按 1 解再精缩
            while ((double) b[0] / sample * ((double) b[1] / sample) > 2.0 * SAFE_PIXELS) sample *= 2;
        } else while (sample * 2 <= 1 / k) sample *= 2;
        Bitmap bm;
        try { bm = decodeSampled(s, sample); }
        catch (OutOfMemoryError oom) {   // 内存紧的机型再降一档采样重试一次（结果小一圈，总比失败好）
            Log.w(TAG, "decode OOM @" + sample + ", retry @" + sample * 2);
            sample *= 2;
            bm = decodeSampled(s, sample);
        }
        if (bm == null) return null;
        // 采样后实际尺寸可能被向上取整，按「目标宽 / 实际宽」重算剩余缩放
        double rest = Math.min(1, (b[0] * k) / bm.getWidth());
        try { return transform(bm, rest, o); }
        catch (OutOfMemoryError oom) { Log.w(TAG, "transform OOM " + bm.getWidth() + "x" + bm.getHeight()); bm.recycle(); return null; }
    }
    private static Bitmap decodeSampled(Src s, int sample) throws IOException {
        BitmapFactory.Options op = new BitmapFactory.Options();
        op.inSampleSize = sample;
        op.inPreferredConfig = Bitmap.Config.ARGB_8888;
        try (InputStream in = s.open()) { return BitmapFactory.decodeStream(in, null, op); }
    }
    @android.annotation.TargetApi(28)
    private static Bitmap decodeHeif(Src s, Tier t, int[] dimsOut) throws Exception {
        android.graphics.ImageDecoder.Source src = s.file != null
                ? android.graphics.ImageDecoder.createSource(s.file)
                : android.graphics.ImageDecoder.createSource(s.cr, s.uri);
        Bitmap bm;
        try {
            bm = android.graphics.ImageDecoder.decodeBitmap(src, (dec, info, so) -> {
                int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                dimsOut[0] = w; dimsOut[1] = h;
                dec.setAllocator(android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE);
                double k = scaleFor(t, w, h);   // full 档 k=1：原分辨率
                if (k < 0.999) dec.setTargetSize(Math.max(1, (int) Math.round(w * k)), Math.max(1, (int) Math.round(h * k)));
            });
        } catch (OutOfMemoryError oom) { Log.w(TAG, "heif decode OOM (" + t.id + ")"); return null; }
        // ImageDecoder 自己按 EXIF 转正（尺寸会对调）；个别机型没转的（90/270 但尺寸没对调）这里补转
        int o = orientation(s);
        if (swapsAxes(o)) {
            int[] raw = bounds(s);
            if (raw != null && raw[0] != raw[1] && raw[0] == dimsOut[0] && raw[1] == dimsOut[1]) {
                dimsOut[0] = raw[1]; dimsOut[1] = raw[0];
                return transform(bm, 1, o);
            }
        }
        return bm;
    }
    // —— 原图区域块（&region=x,y,w,h&w=目标宽）——
    // 坐标按显示方向（EXIF 转正后）给；这里换算回原始像素矩形交给 BitmapRegionDecoder，只解这一块。
    // 同一张图的解码器留 2 个（JPEG 的区域解码要先建索引，每块重开一次很贵），解码时按实例加锁。
    private static final class RegionDec {
        final android.graphics.BitmapRegionDecoder dec; final ParcelFileDescriptor pfd; final int orient;
        RegionDec(android.graphics.BitmapRegionDecoder dec, ParcelFileDescriptor pfd, int orient) { this.dec = dec; this.pfd = pfd; this.orient = orient; }
        void close() { synchronized (this) { try { dec.recycle(); } catch (Exception ignored) {} try { if (pfd != null) pfd.close(); } catch (Exception ignored) {} } }
    }
    private static final java.util.LinkedHashMap<String, RegionDec> REGION = new java.util.LinkedHashMap<String, RegionDec>(4, 0.75f, true) {
        @Override protected boolean removeEldestEntry(java.util.Map.Entry<String, RegionDec> e) {
            if (size() > 2) { e.getValue().close(); return true; }
            return false;
        }
    };
    @SuppressWarnings("deprecation")
    private static RegionDec regionDec(Src s, String ext, String key) throws IOException {
        synchronized (REGION) {
            RegionDec r = REGION.get(key);
            if (r != null) return r;
        }
        int o = isHeif(ext) || "jpg".equals(ext) || "jpeg".equals(ext) || "webp".equals(ext) || "png".equals(ext) ? orientation(s) : ExifInterface.ORIENTATION_NORMAL;
        android.graphics.BitmapRegionDecoder dec;
        ParcelFileDescriptor p = null;
        if (s.file != null) dec = android.graphics.BitmapRegionDecoder.newInstance(s.file.getAbsolutePath(), false);
        else { p = s.pfd(); dec = android.graphics.BitmapRegionDecoder.newInstance(p.getFileDescriptor(), false); }
        if (dec == null) { try { if (p != null) p.close(); } catch (Exception ignored) {} return null; }
        RegionDec r = new RegionDec(dec, p, o);
        synchronized (REGION) {
            RegionDec had = REGION.get(key);
            if (had != null) { r.close(); return had; }
            REGION.put(key, r);
        }
        return r;
    }
    /** 显示方向矩形 → 原始像素矩形（W/H 是原始宽高）。 */
    private static android.graphics.Rect rawRect(int o, int W, int H, int x0, int y0, int x1, int y1) {
        int ax, ay, bx, by;
        switch (o) {
            case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: ax = W - x0; ay = y0; bx = W - x1; by = y1; break;
            case ExifInterface.ORIENTATION_ROTATE_180: ax = W - x0; ay = H - y0; bx = W - x1; by = H - y1; break;
            case ExifInterface.ORIENTATION_FLIP_VERTICAL: ax = x0; ay = H - y0; bx = x1; by = H - y1; break;
            case ExifInterface.ORIENTATION_TRANSPOSE: ax = y0; ay = x0; bx = y1; by = x1; break;
            case ExifInterface.ORIENTATION_ROTATE_90: ax = y0; ay = H - x0; bx = y1; by = H - x1; break;
            case ExifInterface.ORIENTATION_TRANSVERSE: ax = W - y0; ay = H - x0; bx = W - y1; by = H - x1; break;
            case ExifInterface.ORIENTATION_ROTATE_270: ax = W - y0; ay = x0; bx = W - y1; by = x1; break;
            default: ax = x0; ay = y0; bx = x1; by = y1;
        }
        return new android.graphics.Rect(Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by));
    }
    /**
     * 原图区域块：显示方向的 (x,y,w,h) → 输出宽 tw（≤ w，不放大）。先按 2 的幂采样到不小于目标、再精缩 + 按 EXIF 转正。
     * 解不了（格式 BitmapRegionDecoder 不认、矩形落在图外）回 null（调用方 404，前端就停在 max 档）。
     */
    static Bitmap decodeRegion(Src s, String ext, String key, int x, int y, int w, int h, int tw) throws Exception {
        RegionDec rd = regionDec(s, ext, key);
        if (rd == null) return null;
        Bitmap bm;
        int o;
        double k;
        synchronized (rd) {
            int W, H;
            try { W = rd.dec.getWidth(); H = rd.dec.getHeight(); } catch (Exception e) { return null; }   // 已被回收：下次重开
            o = rd.orient;
            boolean sw = swapsAxes(o);
            int dW = sw ? H : W, dH = sw ? W : H;
            int x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(dW, x + w), y1 = Math.min(dH, y + h);
            if (x1 - x0 < 1 || y1 - y0 < 1) return null;
            int outW = Math.max(1, (int) Math.round((double) tw * (x1 - x0) / w));
            k = Math.min(1, (double) outW / (x1 - x0));
            int sample = 1;
            while (sample * 2 <= 1 / k) sample *= 2;
            android.graphics.Rect raw = rawRect(o, W, H, x0, y0, x1, y1);
            BitmapFactory.Options op = new BitmapFactory.Options();
            op.inSampleSize = sample;
            op.inPreferredConfig = Bitmap.Config.ARGB_8888;
            try { bm = rd.dec.decodeRegion(raw, op); }
            catch (OutOfMemoryError oom) { Log.w(TAG, "region OOM " + raw.width() + "x" + raw.height() + "@" + sample); return null; }
            if (bm == null) return null;
            int got = sw ? bm.getHeight() : bm.getWidth();   // 解出来的块在显示方向上的宽
            k = Math.min(1, (double) outW / Math.max(1, got));
        }
        try { return transform(bm, k, o); }
        catch (OutOfMemoryError oom) { bm.recycle(); return null; }
    }
    /** 文件被删 / 改了：丢掉它的区域解码器（键里含 size/mtime，旧键自然不再命中，这里只是早点放内存）。 */
    static void dropRegion(String key) {
        RegionDec r;
        synchronized (REGION) { r = REGION.remove(key); }
        if (r != null) r.close();
    }

    /** 视频取帧（0.2s 处最近关键帧，同云端海报取帧点）；MMR 出的帧已按旋转元数据转正。 */
    static Bitmap videoFrame(Src s, int size, int[] dimsOut) {
        MediaMetadataRetriever mr = new MediaMetadataRetriever();
        ParcelFileDescriptor p = null;
        try {
            if (s.file != null) mr.setDataSource(s.file.getAbsolutePath());
            else { p = s.pfd(); mr.setDataSource(p.getFileDescriptor()); }
            int w = parseInt(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH));
            int h = parseInt(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT));
            int rot = parseInt(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION));
            if (rot == 90 || rot == 270) { int x = w; w = h; h = x; }
            dimsOut[0] = w; dimsOut[1] = h;
            Bitmap b = null;
            if (Build.VERSION.SDK_INT >= 27 && w > 0 && h > 0 && Math.max(w, h) > size) {
                double k = (double) size / Math.max(w, h);
                try { b = mr.getScaledFrameAtTime(200000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, Math.max(1, (int) Math.round(w * k)), Math.max(1, (int) Math.round(h * k))); } catch (Exception ignored) {}
            }
            if (b == null) b = mr.getFrameAtTime(200000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
            if (b == null) b = mr.getFrameAtTime();
            if (b == null) return null;
            int lo = Math.max(b.getWidth(), b.getHeight());
            return lo > size ? transform(b, (double) size / lo, ExifInterface.ORIENTATION_NORMAL) : b;
        } catch (Exception e) { return null; }
        finally { try { mr.release(); } catch (Exception ignored) {} try { if (p != null) p.close(); } catch (Exception ignored) {} }
    }
    /** SAF 系统缩略（走系统媒体缩略缓存，方向已处理）；只在列表档用，且要够大（≥0.6×档）才收。 */
    static Bitmap sysThumb(Src s, int size) {
        if (s.uri == null) return null;
        try {
            Bitmap b = DocumentsContract.getDocumentThumbnail(s.cr, s.uri, new Point(size, size), null);
            if (b == null) return null;
            int lo = Math.max(b.getWidth(), b.getHeight());
            if (lo < size * 0.6) { b.recycle(); return null; }
            return lo > size ? transform(b, (double) size / lo, ExifInterface.ORIENTATION_NORMAL) : b;
        } catch (Exception e) { return null; }
    }

    // —— 磁盘缓存 ——
    private static final ConcurrentHashMap<String, Object> LOCKS = new ConcurrentHashMap<>();
    /** 同一产物只让一个线程生成（列表缩略与查看器常同时要同一张）。 */
    static Object lockFor(String key) { return LOCKS.computeIfAbsent(key, k -> new Object()); }
    static void unlock(String key, Object lk) { LOCKS.remove(key, lk); }
    /** 解码并发上限：一屏几十个缩略同时进来时别把 CPU / 内存打满；超大图单独一条道。 */
    static final Semaphore DECODE = new Semaphore(3), BIG = new Semaphore(1);
    private static final AtomicInteger WRITES = new AtomicInteger();

    static String cacheKey(String path, long size, long mtime, String tier) {
        return sha1Hex(path + "|" + size + "|" + mtime + "|" + tier + "|v2");
    }
    static File cached(File dir, String key) {
        File f = new File(dir, key + ".jpg");
        if (f.isFile() && f.length() > 0) return f;
        f = new File(dir, key + ".webp");
        return f.isFile() && f.length() > 0 ? f : null;
    }
    static String mimeOfCached(File f) { return f.getName().endsWith(".webp") ? "image/webp" : "image/jpeg"; }
    /** 命中时刷新 mtime 当 LRU 时间戳（一小时内命中过的不再写盘）。 */
    static void touch(File f) {
        long now = System.currentTimeMillis();
        if (now - f.lastModified() > 3600_000L) f.setLastModified(now);
    }
    /** 位图 → 缓存文件（不透明 JPEG / 带透明 WebP），tmp 落盘后改名，并发同键先到者赢。 */
    @SuppressWarnings("deprecation")
    static File write(Bitmap bm, Tier t, File dir, String key) throws IOException {
        boolean alpha = bm.hasAlpha();
        Bitmap.CompressFormat fmt = !alpha ? Bitmap.CompressFormat.JPEG
                : Build.VERSION.SDK_INT >= 30 ? Bitmap.CompressFormat.WEBP_LOSSY : Bitmap.CompressFormat.WEBP;
        File out = new File(dir, key + (alpha ? ".webp" : ".jpg"));
        File tmp = new File(dir, key + "." + Thread.currentThread().getId() + ".tmp");
        try (OutputStream os = new BufferedOutputStream(new FileOutputStream(tmp), 65536)) {
            if (!bm.compress(fmt, t.q, os)) { tmp.delete(); return null; }
        }
        if (!tmp.renameTo(out)) { tmp.delete(); if (!out.isFile()) return null; }
        if (WRITES.getAndIncrement() % 40 == 0) trimAsync(dir);
        return out;
    }
    /** 总量 >300MB 时按最近使用时间删到 250MB 以下；顺手清掉崩溃遗留的 .tmp。 */
    static void trimAsync(File dir) {
        new Thread(() -> {
            try {
                File[] fs = dir.listFiles();
                if (fs == null) return;
                long now = System.currentTimeMillis(), total = 0;
                java.util.ArrayList<File> live = new java.util.ArrayList<>();
                for (File f : fs) {
                    if (f.getName().endsWith(".tmp")) { if (now - f.lastModified() > 600_000L) f.delete(); continue; }
                    total += f.length(); live.add(f);
                }
                if (total <= CACHE_MAX) return;
                final java.util.HashMap<File, Long> lm = new java.util.HashMap<>();
                for (File f : live) lm.put(f, f.lastModified());
                live.sort((a, b) -> Long.compare(lm.get(a), lm.get(b)));
                int n = 0;
                for (File f : live) { if (total <= CACHE_LOW) break; long len = f.length(); if (f.delete()) { total -= len; n++; } }
                Log.i(TAG, "cache trim: removed " + n + " files, now " + (total >> 20) + "MB");
            } catch (Exception ignored) {}
        }, "localthumb-trim").start();
    }

    // —— EXIF / 视频元数据 → 文件信息面板 ——
    // 反地理编码：最多 2 条线程、不排队。Geocoder 是阻塞的 binder 调用，超时后 cancel 也打断不了——
    // 两条都卡着时新请求直接被拒、立刻回约略经纬度，不再一个个陪着等满 3 秒
    private static final java.util.concurrent.ThreadPoolExecutor GEO = new java.util.concurrent.ThreadPoolExecutor(
            0, 2, 30, java.util.concurrent.TimeUnit.SECONDS, new java.util.concurrent.SynchronousQueue<>(),
            r -> { Thread t = new Thread(r, "bridge-geo"); t.setDaemon(true); return t; });
    /**
     * {ok,w,h,taken,camera,exposure,place,duration}：w/h 转正后的像素尺寸；place 只到城市（或 1 位小数的约略经纬度），
     * 绝不输出精确坐标。拿不到的字段不出现。
     */
    static String exifJson(Context ctx, Src s, String ext) {
        org.json.JSONObject o = new org.json.JSONObject();
        try {
            o.put("ok", true);
            double[] ll = null;
            if (VID_EXT.contains(ext)) {
                MediaMetadataRetriever mr = new MediaMetadataRetriever();
                ParcelFileDescriptor p = null;
                try {
                    if (s.file != null) mr.setDataSource(s.file.getAbsolutePath());
                    else { p = s.pfd(); mr.setDataSource(p.getFileDescriptor()); }
                    int w = parseInt(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH));
                    int h = parseInt(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT));
                    int rot = parseInt(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION));
                    if (rot == 90 || rot == 270) { int x = w; w = h; h = x; }
                    if (w > 0 && h > 0) { o.put("w", w); o.put("h", h); }
                    long dur = parseLong(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION));
                    if (dur > 0) o.put("duration", dur);
                    String taken = videoDate(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DATE));
                    if (taken != null) o.put("taken", taken);
                    ll = iso6709(mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_LOCATION));
                } finally { try { mr.release(); } catch (Exception ignored) {} try { if (p != null) p.close(); } catch (Exception ignored) {} }
            } else {
                int[] b = bounds(s);
                ExifInterface ex = exif(s);
                int orient = ex == null ? ExifInterface.ORIENTATION_NORMAL : ex.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
                if (b == null && isHeif(ext) && Build.VERSION.SDK_INT >= 28) b = heifSize(s);
                else if (b != null && swapsAxes(orient)) b = new int[]{ b[1], b[0] };
                if (b != null) { o.put("w", b[0]); o.put("h", b[1]); }
                if (ex != null) {
                    String dt = ex.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL);
                    if (dt == null) dt = ex.getAttribute(ExifInterface.TAG_DATETIME);
                    String taken = exifDate(dt);
                    if (taken != null) o.put("taken", taken);
                    String make = trim(ex.getAttribute(ExifInterface.TAG_MAKE)), model = trim(ex.getAttribute(ExifInterface.TAG_MODEL));
                    String cam = model == null ? make : make == null || model.toLowerCase(Locale.ROOT).startsWith(make.toLowerCase(Locale.ROOT)) ? model : make + " " + model;
                    if (cam != null) o.put("camera", cam);
                    java.util.ArrayList<String> xp = new java.util.ArrayList<>();
                    double fn = ex.getAttributeDouble(ExifInterface.TAG_F_NUMBER, 0);
                    if (fn > 0) xp.add("f/" + fmt1(fn));
                    double et = ex.getAttributeDouble(ExifInterface.TAG_EXPOSURE_TIME, 0);
                    if (et > 0) xp.add(et < 1 ? "1/" + Math.round(1 / et) + " s" : fmt1(et) + " s");
                    String iso = trim(ex.getAttribute("PhotographicSensitivity"));
                    if (iso == null) iso = trim(ex.getAttribute(ExifInterface.TAG_ISO_SPEED_RATINGS));
                    if (iso != null && !"0".equals(iso)) xp.add("ISO " + iso);
                    double fl = ex.getAttributeDouble(ExifInterface.TAG_FOCAL_LENGTH, 0);
                    if (fl > 0) xp.add(fmt1(fl) + " mm");
                    if (!xp.isEmpty()) o.put("exposure", android.text.TextUtils.join(" · ", xp));
                    float[] f = new float[2];
                    if (ex.getLatLong(f) && !(f[0] == 0 && f[1] == 0)) ll = new double[]{ f[0], f[1] };
                }
            }
            if (ll != null) { String place = place(ctx, ll[0], ll[1]); if (place != null) o.put("place", place); }
        } catch (Exception e) { Log.w(TAG, "exif: " + e); }
        return o.toString();
    }
    @android.annotation.TargetApi(28)
    private static int[] heifSize(Src s) {
        try {
            android.graphics.ImageDecoder.Source src = s.file != null ? android.graphics.ImageDecoder.createSource(s.file) : android.graphics.ImageDecoder.createSource(s.cr, s.uri);
            final int[] out = new int[2];
            android.graphics.ImageDecoder.decodeBitmap(src, (dec, info, so) -> {
                out[0] = info.getSize().getWidth(); out[1] = info.getSize().getHeight();
                dec.setTargetSize(1, 1);   // 只要尺寸：解成 1×1 几乎不花时间
            }).recycle();
            return out[0] > 0 ? out : null;
        } catch (Exception e) { return null; }
    }
    /** 坐标 → 「城市 · 省 · 国家」。地理编码只拿两位小数的坐标去查（约 1km），查不到给一位小数的约略经纬度（约 11km）。 */
    private static String place(Context ctx, double lat, double lng) {
        final double qlat = Math.round(lat * 100) / 100.0, qlng = Math.round(lng * 100) / 100.0;
        if (android.location.Geocoder.isPresent()) {
            java.util.concurrent.Future<String> fu = null;
            try {
                final Locale loc = L.en(ctx) ? Locale.ENGLISH : Locale.SIMPLIFIED_CHINESE;
                fu = GEO.submit(() -> {
                    @SuppressWarnings("deprecation")
                    java.util.List<android.location.Address> as = new android.location.Geocoder(ctx, loc).getFromLocation(qlat, qlng, 1);
                    if (as == null || as.isEmpty()) return null;
                    android.location.Address a = as.get(0);
                    java.util.LinkedHashSet<String> parts = new java.util.LinkedHashSet<>();
                    for (String x : new String[]{ a.getLocality(), a.getSubAdminArea(), a.getAdminArea(), a.getCountryName() }) {
                        if (x != null && !x.trim().isEmpty() && parts.size() < 3) parts.add(x.trim());
                    }
                    if (a.getLocality() != null && a.getSubAdminArea() != null) parts.remove(a.getSubAdminArea());   // 有城市就不要区县
                    return parts.isEmpty() ? null : android.text.TextUtils.join(" · ", parts);
                });
                String r = fu.get(3, java.util.concurrent.TimeUnit.SECONDS);
                if (r != null) return r;
            } catch (Exception ignored) {
                if (fu != null) fu.cancel(true);   // 超时：取消（线程能被打断就早点让出来）
            }
        }
        return String.format(Locale.US, "≈ %.1f°%s, %.1f°%s", Math.abs(lat), lat >= 0 ? "N" : "S", Math.abs(lng), lng >= 0 ? "E" : "W");
    }
    private static String exifDate(String dt) {
        if (dt == null || dt.length() < 16 || dt.startsWith("0000")) return null;
        // "2024:05:01 12:34:56" → "2024-05-01 12:34"（EXIF 是拍摄地本地时间，原样显示）
        return dt.substring(0, 4) + "-" + dt.substring(5, 7) + "-" + dt.substring(8, 10) + " " + dt.substring(11, 16);
    }
    private static String videoDate(String d) {
        if (d == null || d.length() < 15) return null;
        try {
            java.text.SimpleDateFormat in = new java.text.SimpleDateFormat("yyyyMMdd'T'HHmmss", Locale.US);
            in.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            java.util.Date dt = in.parse(d.substring(0, 15));
            if (dt == null || dt.getTime() < 31536000000L) return null;   // 1904/1970 占位日期
            return new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US).format(dt);
        } catch (Exception e) { return null; }
    }
    private static double[] iso6709(String s) {
        if (s == null) return null;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^([+-]\\d+(?:\\.\\d+)?)([+-]\\d+(?:\\.\\d+)?)").matcher(s.trim());
        if (!m.find()) return null;
        try {
            double lat = Double.parseDouble(m.group(1)), lng = Double.parseDouble(m.group(2));
            return lat == 0 && lng == 0 ? null : new double[]{ lat, lng };
        } catch (Exception e) { return null; }
    }
    private static String trim(String s) { if (s == null) return null; s = s.trim(); return s.isEmpty() ? null : s; }
    private static String fmt1(double v) { return Math.abs(v - Math.round(v)) < 0.05 ? String.valueOf(Math.round(v)) : String.format(Locale.US, "%.1f", v); }
    static int parseInt(String s) { try { return s == null ? 0 : Integer.parseInt(s.trim()); } catch (Exception e) { return 0; } }
    static long parseLong(String s) { try { return s == null ? 0 : Long.parseLong(s.trim()); } catch (Exception e) { return 0; } }
    static String sha1Hex(String s) {
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-1");
            byte[] d = md.digest(s.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder();
            for (byte b : d) sb.append(String.format("%02x", b & 0xff));
            return sb.toString();
        } catch (Exception e) { return Integer.toHexString(s.hashCode()); }
    }
}
