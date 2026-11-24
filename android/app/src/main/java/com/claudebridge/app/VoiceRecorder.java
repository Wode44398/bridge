package com.claudebridge.app;

import android.app.Activity;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.SystemClock;
import android.util.Log;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Antigravity 原生语音录制器（前端 voice-recorder.js 经 window.BridgeVoice 驱动）。
 *
 * 为什么绕开 WebView getUserMedia：
 *   1. Chromium WebView 的 AudioManagerAndroid 依赖 MODIFY_AUDIO_SETTINGS 与 VOICE_COMMUNICATION 路由，
 *      在不同安卓版本 / OEM / 蓝牙耳机下极易抛出误导性的 NotReadableError（"麦克风被占用"），
 *      且首次动态授予 RECORD_AUDIO 后部分 WebView 版本仍缓存旧无设备态直到整页重载；
 *   2. 直接走原生 AudioRecord（MIC → VOICE_RECOGNITION → DEFAULT，16kHz Mono 16-bit PCM WAV 落 cacheDir），
 *      不切通话模式、不把蓝牙耳机降质到 HFP、零 WebView AudioContext/ScriptProcessor 开销；
 *   3. 录完通过 https://appassets.androidplatform.net/__localvoice?id=<id> 零拷贝流式交给前端 fetch → Blob。
 */
final class VoiceRecorder {
    private static final String TAG = "BridgeVoice";
    private static final int MAX_SEC = 300;
    private static final int MAX_READY_FILES = 8;
    private static final int[] SOURCES = new int[]{
            MediaRecorder.AudioSource.MIC,
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.DEFAULT,
    };
    private static final int[] RATES = new int[]{ 16000, 44100, 48000 };

    private final Activity act;
    private final WebView web;
    private final File voiceDir;
    private final Object lock = new Object();
    private final AtomicLong fileSeq = new AtomicLong(System.currentTimeMillis());
    private final LinkedHashMap<String, File> readyFiles = new LinkedHashMap<>(16, 0.75f, true);
    private final ExecutorService opener = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "bridge-voice-open");
        t.setDaemon(true);
        return t;
    });

    private volatile String activeToken = null;
    private volatile boolean stopRequested = false;
    private volatile boolean cancelRequested = false;
    private volatile float liveLevel = 0.04f;
    private AudioRecord activeRec = null;
    private Thread readerThread = null;
    private FinishedResult autoStoppedResult = null;

    private static final class FinishedResult {
        final String token;
        final String id;
        final long size;
        final double durationSec;
        final int sampleRate;
        final boolean empty;

        FinishedResult(String token, String id, long size, double durationSec, int sampleRate, boolean empty) {
            this.token = token;
            this.id = id;
            this.size = size;
            this.durationSec = durationSec;
            this.sampleRate = sampleRate;
            this.empty = empty;
        }
    }

    VoiceRecorder(Activity act, WebView web) {
        this.act = act;
        this.web = web;
        this.voiceDir = new File(act.getCacheDir(), "voice");
        cleanVoiceDir();
    }

    private void cleanVoiceDir() {
        try {
            if (!voiceDir.exists()) return;
            File[] files = voiceDir.listFiles();
            if (files != null) {
                for (File f : files) {
                    try { f.delete(); } catch (Exception ignored) {}
                }
            }
        } catch (Exception ignored) {}
    }

    float level() {
        return liveLevel;
    }

    private void emit(JSONObject o) {
        if (web == null) return;
        final String js = "try{window.__bridgeVoice&&window.__bridgeVoice(" + o.toString() + ")}catch(e){}";
        web.post(() -> {
            try { web.evaluateJavascript(js, null); } catch (Exception ignored) {}
        });
    }

    void emitError(String token, String name, String message) {
        try {
            JSONObject o = new JSONObject();
            o.put("type", "error");
            o.put("token", token == null ? "" : token);
            o.put("name", name == null ? "NotReadableError" : name);
            o.put("message", message == null ? "" : message);
            emit(o);
        } catch (Exception ignored) {}
    }

    void emitStoppedEmpty(String token) {
        try {
            JSONObject o = new JSONObject();
            o.put("type", "stopped");
            o.put("token", token == null ? "" : token);
            o.put("empty", true);
            emit(o);
        } catch (Exception ignored) {}
    }

    private void emitStopped(FinishedResult res) {
        try {
            JSONObject o = new JSONObject();
            o.put("type", "stopped");
            o.put("token", res.token);
            o.put("empty", res.empty);
            if (!res.empty) {
                o.put("id", res.id);
                o.put("size", res.size);
                o.put("durationSec", Math.round(res.durationSec * 100.0) / 100.0);
                o.put("sampleRate", res.sampleRate);
            }
            emit(o);
        } catch (Exception ignored) {}
    }

    private void emitStarted(String token, int sampleRate) {
        try {
            JSONObject o = new JSONObject();
            o.put("type", "started");
            o.put("token", token);
            o.put("sampleRate", sampleRate);
            emit(o);
        } catch (Exception ignored) {}
    }

    private void emitAutoStop(String token) {
        try {
            JSONObject o = new JSONObject();
            o.put("type", "autostop");
            o.put("token", token);
            emit(o);
        } catch (Exception ignored) {}
    }

    void start(final String token) {
        if (token == null || token.isEmpty()) return;
        final Thread prevThread;
        synchronized (lock) {
            if (autoStoppedResult != null) {
                deleteReadyFileLocked(autoStoppedResult.id);
                autoStoppedResult = null;
            }
            cancelRequested = true;
            if (activeRec != null) {
                try { activeRec.stop(); } catch (Exception ignored) {}
            }
            prevThread = readerThread;
            activeToken = token;
            stopRequested = false;
            cancelRequested = false;
            liveLevel = 0.04f;
        }

        opener.execute(() -> {
            if (prevThread != null && prevThread.isAlive()) {
                try { prevThread.join(1200); } catch (InterruptedException ignored) {}
            }
            openAndRecord(token);
        });
    }

    private void openAndRecord(final String token) {
        synchronized (lock) {
            if (cancelRequested || !token.equals(activeToken)) return;
            if (stopRequested) {
                activeToken = null;
                emitStoppedEmpty(token);
                return;
            }
        }

        AudioRecord rec = null;
        int chosenRate = 16000;
        boolean securityErr = false;
        String lastErr = "no supported AudioRecord config";

        for (int src : SOURCES) {
            for (int rate : RATES) {
                int minBuf = AudioRecord.getMinBufferSize(
                        rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                if (minBuf <= 0) {
                    lastErr = "getMinBufferSize(" + rate + ")=" + minBuf;
                    continue;
                }
                int bufBytes = Math.max(minBuf * 2, (rate / 10) * 2);
                if ((bufBytes & 1) != 0) bufBytes++;
                AudioRecord cand = null;
                try {
                    cand = new AudioRecord(
                            src, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufBytes);
                    if (cand.getState() != AudioRecord.STATE_INITIALIZED) {
                        lastErr = "AudioRecord not initialized (src=" + src + ", rate=" + rate + ")";
                        try { cand.release(); } catch (Exception ignored) {}
                        continue;
                    }
                    cand.startRecording();
                    if (cand.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                        lastErr = "AudioRecord failed to enter RECORDSTATE_RECORDING (src=" + src + ", rate=" + rate + ")";
                        try { cand.stop(); } catch (Exception ignored) {}
                        try { cand.release(); } catch (Exception ignored) {}
                        continue;
                    }
                    rec = cand;
                    chosenRate = rate;
                    break;
                } catch (SecurityException se) {
                    securityErr = true;
                    lastErr = String.valueOf(se.getMessage());
                    if (cand != null) {
                        try { cand.release(); } catch (Exception ignored) {}
                    }
                    break;
                } catch (Throwable t) {
                    lastErr = t.getClass().getSimpleName() + ": " + t.getMessage();
                    if (cand != null) {
                        try { cand.release(); } catch (Exception ignored) {}
                    }
                }
            }
            if (rec != null || securityErr) break;
        }

        if (rec == null) {
            Log.w(TAG, "AudioRecord open failed: " + lastErr);
            boolean shouldEmit;
            synchronized (lock) {
                shouldEmit = !cancelRequested && token.equals(activeToken);
                if (token.equals(activeToken)) activeToken = null;
            }
            if (shouldEmit) {
                emitError(token, securityErr ? "NotAllowedError" : "NotReadableError", lastErr);
            }
            return;
        }

        final String id = "v" + Long.toString(fileSeq.incrementAndGet(), 36);
        final File outFile;
        try {
            if (!voiceDir.exists() && !voiceDir.mkdirs() && !voiceDir.isDirectory()) {
                throw new IOException("cannot create voice cache dir");
            }
            outFile = new File(voiceDir, id + ".wav");
        } catch (Throwable t) {
            try { rec.stop(); } catch (Exception ignored) {}
            try { rec.release(); } catch (Exception ignored) {}
            boolean shouldEmit;
            synchronized (lock) {
                shouldEmit = !cancelRequested && token.equals(activeToken);
                if (token.equals(activeToken)) activeToken = null;
            }
            if (shouldEmit) emitError(token, "NotReadableError", String.valueOf(t.getMessage()));
            return;
        }

        final AudioRecord startedRec = rec;
        final int finalRate = chosenRate;
        final long startMs = SystemClock.uptimeMillis();

        synchronized (lock) {
            if (cancelRequested || !token.equals(activeToken)) {
                try { startedRec.stop(); } catch (Exception ignored) {}
                try { startedRec.release(); } catch (Exception ignored) {}
                return;
            }
            if (stopRequested) {
                activeToken = null;
                try { startedRec.stop(); } catch (Exception ignored) {}
                try { startedRec.release(); } catch (Exception ignored) {}
                emitStoppedEmpty(token);
                return;
            }
            activeRec = startedRec;
            Thread reader = new Thread(() -> readLoop(token, id, outFile, startedRec, finalRate, startMs), "bridge-voice-rec");
            reader.setDaemon(true);
            readerThread = reader;
            reader.start();
        }
        emitStarted(token, finalRate);
    }

    private void readLoop(String token, String id, File outFile, AudioRecord rec, int rate, long startMs) {
        long totalSamples = 0;
        final long maxSamples = (long) rate * MAX_SEC;
        boolean hitLimit = false;
        int readErr = 0;
        BufferedOutputStream bos = null;
        try {
            bos = new BufferedOutputStream(new FileOutputStream(outFile), 16384);
            bos.write(new byte[44]); // WAV 头占位，停录后回填精确字节数

            final int chunkSamples = Math.max(256, rate / 32); // ~31ms 一帧，实时音量平滑且灵敏
            final short[] pcm = new short[chunkSamples];
            final byte[] raw = new byte[chunkSamples * 2];

            while (true) {
                if (cancelRequested || stopRequested || !token.equals(activeToken)) break;
                int n = rec.read(pcm, 0, pcm.length);
                if (n > 0) {
                    if (totalSamples + n >= maxSamples) {
                        n = (int) Math.max(0, maxSamples - totalSamples);
                        hitLimit = true;
                    }
                    if (n > 0) {
                        double sq = 0;
                        int bi = 0;
                        for (int i = 0; i < n; i++) {
                            short s = pcm[i];
                            double v = s / 32768.0;
                            sq += v * v;
                            raw[bi++] = (byte) (s & 0xff);
                            raw[bi++] = (byte) ((s >> 8) & 0xff);
                        }
                        bos.write(raw, 0, bi);
                        totalSamples += n;
                        double rms = Math.sqrt(sq / n) * 3.8;
                        liveLevel = (float) Math.max(0.04, Math.min(1.0, rms));
                    }
                    if (hitLimit) break;
                } else if (n < 0) {
                    if (!cancelRequested && !stopRequested && token.equals(activeToken)) {
                        readErr = n;
                    }
                    break;
                }
            }
            bos.flush();
        } catch (Throwable t) {
            Log.w(TAG, "readLoop error", t);
            if (!cancelRequested && !stopRequested && token.equals(activeToken)) {
                readErr = -999;
            }
        } finally {
            liveLevel = 0.04f;
            if (bos != null) {
                try { bos.close(); } catch (Exception ignored) {}
            }
            try { rec.stop(); } catch (Exception ignored) {}
            try { rec.release(); } catch (Exception ignored) {}

            boolean wasCancelled;
            boolean wasStopped;
            synchronized (lock) {
                if (activeRec == rec) activeRec = null;
                if (readerThread == Thread.currentThread()) readerThread = null;
                wasCancelled = cancelRequested || !token.equals(activeToken);
                wasStopped = stopRequested;
                if (token.equals(activeToken) && (wasCancelled || wasStopped || readErr != 0)) {
                    activeToken = null;
                }
            }

            if (wasCancelled) {
                try { outFile.delete(); } catch (Exception ignored) {}
                return;
            }
            if (readErr != 0 && totalSamples == 0) {
                try { outFile.delete(); } catch (Exception ignored) {}
                emitError(token, "NotReadableError", "AudioRecord read error " + readErr);
                return;
            }

            long dataBytes = totalSamples * 2L;
            if (totalSamples == 0) {
                try { outFile.delete(); } catch (Exception ignored) {}
                FinishedResult emptyRes = new FinishedResult(token, id, 0, 0, rate, true);
                if (wasStopped) {
                    emitStopped(emptyRes);
                } else if (hitLimit) {
                    synchronized (lock) {
                        if (token.equals(activeToken)) {
                            activeToken = null;
                            autoStoppedResult = emptyRes;
                        }
                    }
                    emitAutoStop(token);
                }
                return;
            }

            boolean headerOk = writeWavHeader(outFile, rate, dataBytes);
            if (!headerOk) {
                try { outFile.delete(); } catch (Exception ignored) {}
                emitError(token, "NotReadableError", "failed to finalize wav header");
                return;
            }

            double pcmSec = totalSamples / (double) rate;
            double wallSec = Math.max(0.0, (SystemClock.uptimeMillis() - startMs) / 1000.0);
            double durSec = Math.max(pcmSec, wallSec);
            long totalSize = 44L + dataBytes;

            synchronized (lock) {
                putReadyFileLocked(id, outFile);
            }
            FinishedResult res = new FinishedResult(token, id, totalSize, durSec, rate, false);

            if (wasStopped) {
                emitStopped(res);
            } else if (hitLimit) {
                boolean notifyAuto = false;
                synchronized (lock) {
                    if (token.equals(activeToken)) {
                        activeToken = null;
                        autoStoppedResult = res;
                        notifyAuto = true;
                    } else if (stopRequested) {
                        notifyAuto = false;
                    }
                }
                if (notifyAuto) emitAutoStop(token);
                else emitStopped(res);
            } else {
                // 非预期提前退出但已录到有效音频：存作结果，等前端 stop 时取走
                synchronized (lock) {
                    if (token.equals(activeToken)) {
                        activeToken = null;
                        autoStoppedResult = res;
                    }
                }
            }
        }
    }

    private void putReadyFileLocked(String id, File f) {
        readyFiles.put(id, f);
        while (readyFiles.size() > MAX_READY_FILES) {
            Iterator<Map.Entry<String, File>> it = readyFiles.entrySet().iterator();
            if (!it.hasNext()) break;
            Map.Entry<String, File> oldest = it.next();
            it.remove();
            try { oldest.getValue().delete(); } catch (Exception ignored) {}
        }
    }

    private void deleteReadyFileLocked(String id) {
        if (id == null) return;
        File f = readyFiles.remove(id);
        if (f != null) {
            try { f.delete(); } catch (Exception ignored) {}
        }
    }

    private static boolean writeWavHeader(File file, int sampleRate, long dataBytes) {
        RandomAccessFile raf = null;
        try {
            raf = new RandomAccessFile(file, "rw");
            byte[] h = new byte[44];
            long riffSize = 36L + dataBytes;
            int byteRate = sampleRate * 2;
            h[0] = 'R'; h[1] = 'I'; h[2] = 'F'; h[3] = 'F';
            putLe32(h, 4, riffSize);
            h[8] = 'W'; h[9] = 'A'; h[10] = 'V'; h[11] = 'E';
            h[12] = 'f'; h[13] = 'm'; h[14] = 't'; h[15] = ' ';
            putLe32(h, 16, 16);        // fmt chunk size
            putLe16(h, 20, 1);         // PCM
            putLe16(h, 22, 1);         // mono
            putLe32(h, 24, sampleRate);
            putLe32(h, 28, byteRate);
            putLe16(h, 32, 2);         // block align
            putLe16(h, 34, 16);        // bits per sample
            h[36] = 'd'; h[37] = 'a'; h[38] = 't'; h[39] = 'a';
            putLe32(h, 40, dataBytes);
            raf.seek(0);
            raf.write(h);
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "writeWavHeader failed", t);
            return false;
        } finally {
            if (raf != null) {
                try { raf.close(); } catch (Exception ignored) {}
            }
        }
    }

    private static void putLe16(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xff);
        b[off + 1] = (byte) ((v >> 8) & 0xff);
    }

    private static void putLe32(byte[] b, int off, long v) {
        b[off] = (byte) (v & 0xff);
        b[off + 1] = (byte) ((v >> 8) & 0xff);
        b[off + 2] = (byte) ((v >> 16) & 0xff);
        b[off + 3] = (byte) ((v >> 24) & 0xff);
    }

    void stop(final String token) {
        FinishedResult cached = null;
        boolean emptyNow = false;
        AudioRecord recToStop = null;
        synchronized (lock) {
            if (autoStoppedResult != null && (token == null || token.equals(autoStoppedResult.token))) {
                cached = autoStoppedResult;
                autoStoppedResult = null;
            } else if (token != null && token.equals(activeToken)) {
                stopRequested = true;
                recToStop = activeRec;
            } else {
                emptyNow = true;
            }
        }
        if (cached != null) {
            emitStopped(cached);
            return;
        }
        if (emptyNow) {
            emitStoppedEmpty(token);
            return;
        }
        if (recToStop != null) {
            try { recToStop.stop(); } catch (Exception ignored) {}
        }
    }

    void cancel(final String token) {
        AudioRecord recToStop = null;
        synchronized (lock) {
            if (autoStoppedResult != null && (token == null || token.equals(autoStoppedResult.token))) {
                deleteReadyFileLocked(autoStoppedResult.id);
                autoStoppedResult = null;
            }
            if (token == null || token.equals(activeToken)) {
                cancelRequested = true;
                activeToken = null;
                liveLevel = 0.04f;
                recToStop = activeRec;
            }
        }
        if (recToStop != null) {
            try { recToStop.stop(); } catch (Exception ignored) {}
        }
    }

    void releaseFile(String id) {
        if (id == null || id.isEmpty()) return;
        synchronized (lock) {
            deleteReadyFileLocked(id);
        }
    }

    WebResourceResponse serve(String id) {
        if (id == null || !id.matches("[a-zA-Z0-9_-]{1,40}")) {
            return notFound();
        }
        File f;
        synchronized (lock) {
            f = readyFiles.get(id);
        }
        if (f == null || !f.isFile()) return notFound();
        try {
            Map<String, String> h = new HashMap<>();
            h.put("Content-Length", String.valueOf(f.length()));
            h.put("Cache-Control", "no-store");
            return new WebResourceResponse("audio/wav", null, 200, "OK", h, new FileInputStream(f));
        } catch (IOException e) {
            return notFound();
        }
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                new HashMap<>(), new ByteArrayInputStream("not found".getBytes()));
    }

    void shutdown() {
        cancel(null);
        opener.shutdownNow();
        synchronized (lock) {
            for (File f : readyFiles.values()) {
                try { f.delete(); } catch (Exception ignored) {}
            }
            readyFiles.clear();
        }
    }
}
