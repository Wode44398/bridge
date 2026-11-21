package com.claudebridge.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.KeyEvent;
import android.view.WindowManager;
import android.text.InputType;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.LinearLayout;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 「悬浮外壳」前台服务（设计文档 §12.2 / §12.3 Phase E）。
 *
 * 【双窗口架构（修「下拉抽搐」）】：
 *   · 画层 drawWin = 全屏 + FLAG_NOT_TOUCHABLE 的悬浮窗，托管 CapsuleView 画纯黑胶囊四态。
 *     **永不 resize**（可见胶囊绝不因窗口重排抽搐）、全屏穿透（NOT_TOUCHABLE 不挡下面 app）。
 *   · 触层 touchWin = 一个**隐形小窗**（不画任何东西），按状态由 CapsuleView 的 TouchRegion 回调 resize，
 *     捕获手势经 CapsuleView.handleTouch 转发。隐形 → 它 resize 没有视觉抖动；利用「DOWN 落点窗口捕获
 *     整条手势」，待机触层只需胶囊大小即可收下拉的 MOVE/UP。
 *
 * 浮在【任意 app】之上、bridge 退后台/被划掉都在（服务在=球在）。需「显示在其它应用上层」(SYSTEM_ALERT_WINDOW)。
 * E2：由 PhoneControlService 当状态协调器驱动本服务、按需拉 WebView 对话层。
 */
public class FloatingShellService extends Service {
    static final String CH = "bridge_float_shell";
    static final int ID = 7102;
    static final String ACTION_STOP = "stop";
    public static volatile boolean RUNNING = false;

    // —— E2 协调器入口（§12.2b）：同进程内 PhoneControlService 静态直调，转主线程驱动 drawView ——
    private static volatile FloatingShellService sInstance;
    private static final Handler sMain = new Handler(Looper.getMainLooper());

    private WindowManager wm;
    private CapsuleView drawView;
    private View touchView;
    private WindowManager.LayoutParams drawLp, touchLp;
    private boolean touchViaAcc = false;   // #166：触层是否借无障碍 TYPE_ACCESSIBILITY_OVERLAY 挂（卡挖孔一圈）

    // —— 纯原生 AI 交互：原生输入条 + 原生 SSE 传输（ClaudeStream）+ 原生胶囊状态。无 WebView。——
    private android.view.View inputView;        // 原生输入条（透明 EditText 叠在胶囊输入面板上，仅输入态显示）
    private EditText inputEdit;
    private WindowManager.LayoutParams inputLp;
    private boolean inputShown = false;
    private ClaudeStream stream;                // 原生 Claude 对话流（POST /api/chat 的 SSE，纯 Java 解析事件）
    private float cutD = 90f, cutCx = 540f, cutTop = 12f;   // 真机挖孔几何（setCut 存，已含手动校准，用于定位输入条）
    private float rawD = 90f, rawCx = 540f, rawTop = 12f;   // 还原真圆【未叠校准】：换算基准，refreshCutoutCal 重叠加用
    private String cutSource = "default";   // 几何来源：live(画层自身 insets 实时)>cache(MainActivity 存的 SP)>default(瞎猜)。诊断用
    private int winOffX = 0, winOffY = 0;    // 画层窗口原点相对屏幕的偏移：个别 ROM 不让悬浮窗伸进挖孔区时非 0，触层定位要补偿
    // —— 胶囊挂载会话（维护者内部的胶囊挂载方案）：拖菊花挂载时存，submitInput 随每轮带给 ClaudeStream ——
    private String mountKind, mountSessionId, mountModel, mountEffort;
    // 挂载真热身（维护者选「挂载时真跑一遍热身」）：发一条预热消息让模型进入操控角色 + 建好会话(sessionId 回填)，
    // 下拉对话 continue 续连；全程静默(保持思考动画、不弹输出态)。onDone/onError/超时 → 待命 + 震 B。
    private volatile boolean preheating = false;
    private final Runnable preheatTimeout = this::preheatDone;   // 热身卡住(网络)兜底：别永远停在思考态
    private static final String PREHEAT_PROMPT =
        "[系统·挂载预热] 你刚被挂载到用户这台安卓手机顶部的悬浮胶囊里待命。用户接下来会下拉胶囊给你下指令，"
      + "多半是让你【操控这台手机】帮他做事（你有 mcp__phoneControl__* 那组工具、以及本机已沉淀的各 app 操作经验）。"
      + "现在请【只用一句话】确认你已就绪即可——【不要调用任何工具、不要做任何操作】。"
      + "记住之后的风格：回复尽量简短(小屏胶囊)，操作类需求先 phone_screen 看当前屏幕再动手，能用经验就别重复试探。";
    private final ClaudeStream.Listener preheatCb = new ClaudeStream.Listener() {
        @Override public void onText(String t) {}        // 静默：热身全程不弹输出态、保持思考动画
        @Override public void onThinking() {}
        @Override public void onToolUse() {}
        @Override public void onDone(String t) { sMain.post(FloatingShellService.this::preheatDone); }
        @Override public void onError(String m) { sMain.post(FloatingShellService.this::preheatDone); }
    };

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        sInstance = this;
        PhoneControlService.installCrashReporter(this);
        ensureChannel(this);
    }

    // —— E2 协调器静态入口：PhoneControlService 把真实操控活动 / 高危确认驱动到本悬浮壳 ——
    /** 截图前后显隐胶囊画层：让 Claude 的截图【不含悬浮胶囊】(takeScreenshot 截的是合成屏、会带上 overlay)。 */
    static void setDrawVisible(boolean v) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> { if (s.drawView != null) s.drawView.setVisibility(v ? View.VISIBLE : View.GONE); });
    }
    /** HUD 态：dormant/thinking/acting（同进程，转主线程交给 CapsuleView）。 */
    static void setAgentState(String state) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> { if (s.drawView != null) s.drawView.setAgentState(state); });
    }
    /** 高危确认：胶囊展开 ✕/√ 卡片，用户点完回调（§13.2⑥）。壳不在 → 立即回 false 让 PC 回退站内确认。 */
    static void askConfirm(String text, CapsuleView.ConfirmCb cb) {
        final FloatingShellService s = sInstance;
        if (s == null) { if (cb != null) cb.onResult(false); return; }
        sMain.post(() -> {
            if (s.drawView != null) s.drawView.showConfirm(text, cb);
            else if (cb != null) cb.onResult(false);
        });
    }
    /** 撤下确认卡片（超时未作答）。 */
    static void dismissConfirm() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> { if (s.drawView != null) s.drawView.dismissConfirm(); });
    }
    /** 拉起原生输入条（双击 / 下拉胶囊）。 */
    static void showInput() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(s::showInputInternal);
    }
    /** 收起输入条（提交 / Claude 开始动手）。 */
    static void hideInput() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(s::hideInputInternal);
    }

    // —— 胶囊挂载 Claude（维护者内部的胶囊挂载方案 §2）：前端拖菊花进判定区松手 → NativeStore.mountClaude → 这里 ——
    /** 挂载：记住会话配置 + 经验库预热（§2.4 轻量挂载，不起 query）→ 预热态(思考动画) → 待命(辉光亮 + 震 B)。 */
    static void mountClaude(String kind, String sessionId, String model, String effort) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> {
            if (s.drawView == null) return;
            s.mountKind = "continue".equals(kind) ? "continue" : "new";
            s.mountSessionId = "continue".equals(kind) ? sessionId : null;   // new：首条指令后由 SDK 回填
            s.mountModel = model; s.mountEffort = effort;
            if (s.stream == null) s.stream = new ClaudeStream(s);
            s.stream.setMountConfig(s.mountSessionId, model, effort);
            // 挂载即 armed：触层立刻归位挖孔区、辉光开始渐入。【修关键 bug】此前 armed 在预热完才置 true，
            // 预热态 touchRegion 命中「!armed → {0,0,1,1}」把触层甩到屏幕左上角，挖孔区收不到触摸 →
            // 预热态手势全错乱（下拉碰空、触层归位瞬间坐标跳变被连点判定误吃成 tap 累加触发卸载）。
            s.drawView.setArmed(true);
            s.drawView.setAgentState("thinking");   // 预热态：思考动画（§2.4）
            new Thread(() -> {
                s.postPreheat();                     // 暖经验缓存进内存（零输出）
                // 真热身：发一条预热消息让模型进入操控角色 + 建好会话(sessionId 回填)，下拉对话续连。
                // 全程静默(思考动画持续、不弹输出态)；onDone/onError/超时 → 待命 + 震 B。
                sMain.post(() -> {
                    if (s.drawView == null || s.stream == null) return;
                    s.preheating = true;
                    s.stream.send(PREHEAT_PROMPT, s.preheatCb);
                    sMain.postDelayed(s.preheatTimeout, 20000);   // 热身卡住兜底：到点没回也进待命
                });
            }).start();
        });
    }
    /** 卸载（连点5 / 前端主动）：断流 + 清会话 + 辉光渐暗消失 + 震 C。 */
    static void unmount() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(s::unmountInternal);
    }
    /** 拖菊花进/出判定区：胶囊变大（吸纳预备）+ 进区震 A。 */
    static void capsuleDropHint(boolean inZone) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> {
            if (s.drawView == null) return;
            s.drawView.setDropHint(inZone);
            if (inZone) s.vibrateTick();   // 震 A：进区吸附
        });
    }
    /** 热身完成(onDone/onError/超时) → 待命 + 震 B 就绪。防 onDone 与超时重复触发。 */
    private void preheatDone() {
        if (!preheating) return;
        preheating = false;
        sMain.removeCallbacks(preheatTimeout);
        if (drawView != null) { drawView.setAgentState("dormant"); vibrateReady(); }
    }
    private void unmountInternal() {
        try { if (stream != null) { stream.cancel(); stream.clearSession(); } } catch (Exception ignored) {}
        preheating = false; sMain.removeCallbacks(preheatTimeout);   // 卸载也收掉热身态
        streamActive = false; clearTimers(); inAnswering = false; sReplyOpenUntil = 0;
        mountKind = null; mountSessionId = null;
        if (drawView != null) {
            drawView.setAgentState("dormant");
            drawView.setArmed(false);   // 辉光渐暗消失
        }
        vibrateUnmount();   // 震 C：丝滑渐弱
    }
    /** 双击打断（§2.5）：有对话在跑 → 断本地流 + POST /api/stop 停后端 gen，回待命；没在跑则无操作。 */
    private void interruptStream() {
        if (!streamActive || stream == null) return;
        try { stream.cancel(); stream.stopRemote(); } catch (Exception ignored) {}
        streamActive = false; clearTimers(); inAnswering = false; sReplyOpenUntil = 0;
        if (drawView != null) drawView.setAgentState("dormant");   // 打断后回待命（辉光仍亮=仍挂载）
        vibrateTick();   // 轻反馈
    }
    // —— 三种震动（§4，手感必须区分）：A/B 清脆短促(EFFECT_CLICK/HEAVY_CLICK)、C 丝滑渐弱(waveform 渐弱包络) ——
    private android.os.Vibrator vibrator() { return (android.os.Vibrator) getSystemService(VIBRATOR_SERVICE); }
    private void vibrateTick() {   // 手感 A：进判定区，清脆"咔哒"
        try {
            android.os.Vibrator v = vibrator(); if (v == null) return;
            if (Build.VERSION.SDK_INT >= 29) v.vibrate(android.os.VibrationEffect.createPredefined(android.os.VibrationEffect.EFFECT_CLICK));
            else if (Build.VERSION.SDK_INT >= 26) v.vibrate(android.os.VibrationEffect.createOneShot(18, android.os.VibrationEffect.DEFAULT_AMPLITUDE));
            else v.vibrate(18);
        } catch (Exception ignored) {}
    }
    private void vibrateReady() {   // 手感 B：预热就绪，略强确认（与 A 同族）
        try {
            android.os.Vibrator v = vibrator(); if (v == null) return;
            if (Build.VERSION.SDK_INT >= 29) v.vibrate(android.os.VibrationEffect.createPredefined(android.os.VibrationEffect.EFFECT_HEAVY_CLICK));
            else if (Build.VERSION.SDK_INT >= 26) v.vibrate(android.os.VibrationEffect.createOneShot(28, 255));
            else v.vibrate(28);
        } catch (Exception ignored) {}
    }
    private void vibrateUnmount() {   // 手感 C：卸载，丝滑柔和、稍长、渐弱（与 A/B 明显不同）
        try {
            android.os.Vibrator v = vibrator(); if (v == null) return;
            if (Build.VERSION.SDK_INT >= 26)
                v.vibrate(android.os.VibrationEffect.createWaveform(new long[]{0, 45, 25, 35, 25, 25}, new int[]{0, 130, 0, 80, 0, 40}, -1));
            else v.vibrate(new long[]{0, 45, 25, 35, 25, 25}, -1);
        } catch (Exception ignored) {}
    }
    // 经验库预热（§5.3）：POST /api/phone-control/preheat，把经验读进 PC 内存。不发对话、零输出。
    private void postPreheat() {
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        String base0 = sp.getString("bridge-server", "");
        String token = sp.getString("bridge-token", null);
        if (base0 == null || base0.isEmpty()) return;
        String base = base0.replaceAll("/+$", "");
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/phone-control/preheat").openConnection();
            c.setRequestMethod("POST");
            if (token != null && !token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("X-Bridge-Device", DeviceIdentity.id(this));
            c.setRequestProperty("Content-Type", "application/json");
            c.setConnectTimeout(8000); c.setReadTimeout(8000); c.setDoOutput(true);
            OutputStream os = c.getOutputStream(); os.write("{}".getBytes("UTF-8")); os.close();
            c.getResponseCode(); c.disconnect();
        } catch (Exception ignored) {}
    }
    // —— 动画协调：按 Claude 实时活动交错切 输出态/行动态/思考态（说话→输出·操作→行动·间隔→思考）——
    // 输出态【最短停留 2.5s】：说话弹出输出态后强制留住 2.5s，哪怕这期间 Claude 又要操作也排到 2.5s 后再切走。
    static volatile boolean streamActive = false;   // 胶囊对话进行中（ClaudeStream 拥有胶囊；PhoneControlService.driveShell 让位）
    private static final long ANSWER_DWELL_MS = 2500;   // 输出态最短停留（说话后至少留这么久再切走）
    private static final long GAP_TOOL_MS = 2500;        // 行动态后静默此久 → 回思考态
    // 需求②「不隐藏回复」：回复窗当前显示到的 uptime 时刻（说话时置 now+dwell，回复窗一消失就清 0）。
    // PhoneControlService 执行会遮挡/干扰回复窗的操作（截图/点按/手势）前，先 awaitReplyGap 等它归 0 再动手。
    private static volatile long sReplyOpenUntil = 0;
    private long answeringAt = 0;
    private boolean inAnswering = false;
    private final Runnable gapToThinking = () -> { inAnswering = false; sReplyOpenUntil = 0; if (drawView != null) drawView.setAgentState("thinking"); };
    private final Runnable pendingActing = () -> { inAnswering = false; sReplyOpenUntil = 0; if (drawView != null) drawView.setAgentState("acting"); sMain.postDelayed(gapToThinking, GAP_TOOL_MS); };
    private void clearTimers() { sMain.removeCallbacks(gapToThinking); sMain.removeCallbacks(pendingActing); }

    /**
     * 需求②：操控前等胶囊「回复窗」自然消失——不隐藏回复，把会遮挡/干扰它的操作排到回复窗消失后再执行。
     * 仅胶囊对话进行中（streamActive）生效；capped（maxWaitMs）防死等。在 PhoneControlService 的 worker 线程调。
     */
    static void awaitReplyGap(long maxWaitMs) {
        if (!streamActive) return;
        long deadline = SystemClock.uptimeMillis() + Math.max(0, maxWaitMs);
        while (streamActive) {
            long now = SystemClock.uptimeMillis();
            if (sReplyOpenUntil <= now) return;   // 回复窗已消失 → 放行
            if (now >= deadline) return;          // 到 cap → 别再等（防卡）
            try { Thread.sleep(60); } catch (InterruptedException e) { return; }
        }
    }

    /** Claude 说话（流式正文）→ 输出态；done=最终（停在回复态）。 */
    static void onReply(String text, boolean done) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> {
            if (s.drawView == null) return;
            s.drawView.showReply(text, done);
            s.clearTimers();
            if (done) { streamActive = false; s.inAnswering = false; sReplyOpenUntil = 0; return; }   // 收尾 → 停在回复态
            s.inAnswering = true; s.answeringAt = SystemClock.uptimeMillis();
            sReplyOpenUntil = s.answeringAt + ANSWER_DWELL_MS;                   // 回复窗显示到此刻（操作要等它过）
            sMain.postDelayed(s.gapToThinking, ANSWER_DWELL_MS);                 // 说话停 2.5s 后 → 思考态
        });
    }
    /** Claude 在想（还没出正文）→ 思考态。 */
    static void onThinking() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> { s.clearTimers(); s.inAnswering = false; sReplyOpenUntil = 0; if (s.drawView != null) s.drawView.setAgentState("thinking"); });
    }
    /** Claude 调工具（操作手机）→ 行动态；但若刚弹出输出态不到 2.5s，先把输出态留满再切。 */
    static void onToolUse() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> {
            if (s.drawView == null) return;
            long sinceAns = SystemClock.uptimeMillis() - s.answeringAt;
            if (s.inAnswering && sinceAns < ANSWER_DWELL_MS) {
                s.clearTimers();
                sMain.postDelayed(s.pendingActing, ANSWER_DWELL_MS - sinceAns);   // 输出态留满 2.5s 再切行动态
            } else {
                s.clearTimers(); s.inAnswering = false;
                s.drawView.setAgentState("acting");
                sMain.postDelayed(s.gapToThinking, GAP_TOOL_MS);
            }
        });
    }
    /** 出错 → 回复态显示错误文案。 */
    static void onAgentError(String msg) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> { if (s.drawView != null) s.drawView.showReply(L.t(s, "出错了：", "Something went wrong: ") + msg, true); streamActive = false; s.inAnswering = false; sReplyOpenUntil = 0; s.clearTimers(); });
    }

    static void ensureChannel(Context ctx) { ensureChannel(ctx, false); }
    /** relabel=true：界面语言切换后只给【已存在】的通道换名称/说明（沿用其当前重要性，系统不会改用户的通知设置）。 */
    static void ensureChannel(Context ctx, boolean relabel) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel old = nm.getNotificationChannel(CH);
        if ((old != null) != relabel) return;
        NotificationChannel c = new NotificationChannel(CH, L.t(ctx, "悬浮外壳", "Floating capsule"),
                old != null ? old.getImportance() : NotificationManager.IMPORTANCE_LOW);
        c.setDescription(L.t(ctx, "Claude 悬浮球浮在其它应用上时常驻显示，点「停止」可关闭",
                "Shown while the Claude capsule floats over other apps. Tap “Stop” to close it."));
        c.setShowBadge(false);
        nm.createNotificationChannel(c);
    }

    /** 界面语言切换：常驻通知按新语言重发（同 id 替换，不新增）。 */
    static void refreshNotification(Context ctx) {
        if (!RUNNING) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(ID, buildOngoing(ctx));
        } catch (Exception ignored) {}
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) { stopShell(); return START_NOT_STICKY; }

        Notification n = buildOngoing(this);
        try {
            // specialUse：悬浮胶囊不做数据同步，且 dataSync 的 6h/24h 上限会让它开半天就消失。
            if (Build.VERSION.SDK_INT >= 34) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(ID, n);
        } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }

        if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(this)) { stopShell(); return START_NOT_STICKY; }

        if (drawView == null) addOverlay();
        RUNNING = true;
        getSharedPreferences("bridge", MODE_PRIVATE).edit().putBoolean("floatShellOn", true).apply();
        return START_STICKY;
    }

    /** 系统判前台服务超时（A14+ 配额；specialUse 正常不触发，兜底防
        ForegroundServiceDidNotStopInTimeException 崩溃）。必须自行停服。 */
    @Override public void onTimeout(int startId) { stopShell(); }

    private void addOverlay() {
        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        int type = Build.VERSION.SDK_INT >= 26
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;

        // —— 画层：全屏、NOT_TOUCHABLE、永不 resize —— 可见胶囊绝不抽搐，且全屏穿透不挡下面 app。
        drawView = new CapsuleView(this);
        drawLp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT, type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                        // Service 挂的窗默认【不开】硬件加速 → 全屏半透明软件层在部分机型合成发灰/透；
                        // 开 GPU 合成让纯黑就是纯黑（BlurMaskFilter 辉光在 API28+ 硬件层照常）。
                        | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
                PixelFormat.TRANSLUCENT);
        drawLp.gravity = Gravity.TOP | Gravity.START;
        drawLp.x = 0; drawLp.y = 0;
        if (Build.VERSION.SDK_INT >= 28)
            drawLp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;

        // 【挖孔活水】画层自身的 window insets 就带 DisplayCutout——本窗坐标系、当前旋转/分辨率下的实时值，
        // 且旋转/三星切分辨率时系统会重派发。有它就不依赖 MainActivity 缓存的 SP（缓存会因横屏采集、
        // FHD+↔QHD+ 切换、或从未打开过 app 而错/缺——S26 Ultra「胶囊没找准挖孔」的主要来源）。
        // applyCutout()（缓存/兜底）仍先跑一遍垫底，本回调到货后覆盖为 live。
        if (Build.VERSION.SDK_INT >= 28) {
            drawView.setOnApplyWindowInsetsListener((v, insets) -> {
                try {
                    android.view.DisplayCutout dc = insets.getDisplayCutout();
                    if (dc != null && dc.getBoundingRects() != null && !dc.getBoundingRects().isEmpty()) {
                        android.graphics.Rect rc = dc.getBoundingRects().get(0);
                        for (android.graphics.Rect r : dc.getBoundingRects()) if (r.top < rc.top) rc = r;
                        final android.graphics.Rect fr = new android.graphics.Rect(rc);
                        v.post(() -> applyLiveCutout(fr));   // 布局完成后再取窗口原点偏移（此刻 getLocationOnScreen 还没准）
                    }
                } catch (Exception ignored) {}
                return insets;
            });
        }

        // —— 触层：小、隐形、可接触摸；按状态 resize（隐形 → 无视觉抖动），把手势转发给画层 ——
        // #166：无障碍开着 → 借它挂 TYPE_ACCESSIBILITY_OVERLAY（层级更高、可能收到挖孔/状态栏内触摸），
        //   触发区精准卡挖孔一圈；无障碍不可用 / 挂失败 → 退普通 overlay（挖孔下方，原行为）。
        BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
        touchViaAcc = acc != null;
        int touchType = touchViaAcc ? WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY : type;
        touchView = new View(this);
        touchLp = new WindowManager.LayoutParams(
                10, 10, touchType,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT);
        touchLp.gravity = Gravity.TOP | Gravity.START;
        touchLp.x = 0; touchLp.y = 0;
        if (Build.VERSION.SDK_INT >= 28)
            touchLp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
        // handleTouch 用【画层视图坐标】做几何判定 → 把触层屏幕坐标减回窗口原点偏移（winOff 非 0 仅见于
        // 不让悬浮窗伸进挖孔区的 ROM，正常机型恒 0、行为不变）。
        touchView.setOnTouchListener((v, ev) -> drawView.handleTouch(ev, touchLp.x - winOffX, touchLp.y - winOffY));

        // CapsuleView 按状态回调触层该多大；隐形窗 resize 不会有可见抖动。
        // 回调给的 x/y 是画层视图坐标；触层窗口定位用屏幕坐标 → 加上画层窗口原点偏移。
        drawView.setTouchRegionListener((x, y, w, h) -> {
            if (touchLp == null || touchView == null) return;
            touchLp.x = x + winOffX; touchLp.y = y + winOffY; touchLp.width = Math.max(1, w); touchLp.height = Math.max(1, h);
            BridgeAccessibilityService a = BridgeAccessibilityService.instance;
            if (touchViaAcc && a != null) a.updateOverlayView(touchView, touchLp);
            else if (wm != null) { try { wm.updateViewLayout(touchView, touchLp); } catch (Exception ignored) {} }
        });
        drawView.setSummonListener(this::showInputInternal);   // 下拉待机胶囊（§2.5）→ 拉起原生输入条发指令
        drawView.setInterruptListener(this::interruptStream);  // 双击 → 打断当前进程（§2.5）
        drawView.setUnmountListener(this::unmountInternal);    // 连点 5 次 → 卸载回空壳（§2.5/§2.7）
        drawView.setTightHotzone(touchViaAcc);                  // #166：无障碍触层 → 热区卡挖孔一圈

        try {
            wm.addView(drawView, drawLp);
            boolean touchOk = false;
            if (touchViaAcc && acc != null) touchOk = acc.addOverlayView(touchView, touchLp);
            if (!touchOk) {   // 无障碍不可用 / 挂失败 → 退普通 overlay（挖孔下方）
                touchViaAcc = false;
                drawView.setTightHotzone(false);
                touchLp.type = type;
                wm.addView(touchView, touchLp);
            }
        } catch (Exception e) { stopShell(); return; }
        applyCutout();   // → drawView.setCutout → emitTouchRegion → 给触层定位
    }

    /** 三星 One UI 等把圆孔报成「竖条」(h>w)：直径=宽、圆底对齐、圆顶=底−直径−0.75px 补偿；
        否则已是紧外接，原样用。返回 {D, cx, top}。 */
    private float[] restoreCircle(float x, float y, float w, float h, float density) {
        if (h > w + density) return new float[] { w, x + w / 2f, y + h - w - 0.75f * density };
        return new float[] { w, x + w / 2f, y };
    }

    /** 统一落几何：CapsuleView 重画+触层重定位（setCutout 内部 emitTouchRegion），原生输入条跟随挖孔下沿。 */
    private void setCut(float D, float cx, float top, String source) {
        cutD = D; cutCx = cx; cutTop = top; cutSource = source;
        if (drawView != null) drawView.setCutout(D, cx, top);
        if (inputLp != null) {
            inputLp.y = Math.round(top + D);
            if (inputShown && inputView != null && wm != null)
                try { wm.updateViewLayout(inputView, inputLp); } catch (Exception ignored) {}
        }
    }

    /** 还原真圆(未校准)落地：记基准值，叠加【手动校准】后应用。校准 = 设置页「校准挖孔位置」拖出的差值
        （raw px，dx/dy=圆心平移、ds=直径增减，SP cutout_cal_*）——S26U 等机型 ROM 上报矩形带不对称留白，
        竖条还原推不出真圆，只能一次性人工定标；老机型没校准过恒 0、行为不变。 */
    private void setCutRaw(float D, float cx, float top, String source) {
        rawD = D; rawCx = cx; rawTop = top;
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        int dx = sp.getInt("cutout_cal_dx", 0), dy = sp.getInt("cutout_cal_dy", 0), ds = sp.getInt("cutout_cal_ds", 0);
        setCut(D + ds, cx + dx, top + dy - ds / 2f, source);
    }

    /** 校准值变了（NativeStore.setCutoutCal）：对当前基准重叠加，胶囊即时挪位。 */
    static void refreshCutoutCal() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> { if (s.drawView != null) s.setCutRaw(s.rawD, s.rawCx, s.rawTop, s.cutSource); });
    }

    /** 活水到货：画层自身 insets 的挖孔矩形（已是本窗坐标系、当前分辨率实时值）→ 还原真圆覆盖缓存。
        顺带取窗口原点相对屏幕的偏移（个别 ROM 不让悬浮窗伸进挖孔区时非 0），给触层定位补偿。 */
    private void applyLiveCutout(android.graphics.Rect rc) {
        if (drawView == null) return;
        int[] loc = new int[2];
        try { drawView.getLocationOnScreen(loc); } catch (Exception ignored) { loc[0] = 0; loc[1] = 0; }
        winOffX = loc[0]; winOffY = loc[1];
        float density = getResources().getDisplayMetrics().density;
        float[] g = restoreCircle(rc.left, rc.top, rc.width(), rc.height(), density);
        setCutRaw(g[0], g[1], g[2], "live");
    }

    /** 垫底：读 MainActivity 在 inset 回调里存的挖孔缓存（raw px）。校验采集时窗口尺寸——
        横竖屏与当前不符判废（横屏采集的坐标画出来整体错位）、宽度不同按比例换算（三星「屏幕分辨率」
        FHD+↔QHD+ 切换）。缓存不可用退「状态栏下 22dp 居中」估算，等 live insets 到货覆盖。 */
    private void applyCutout() {
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        DisplayMetrics dm = getResources().getDisplayMetrics();
        float density = dm.density;
        int bx = sp.getInt("cutout_px_x", -1), by = sp.getInt("cutout_px_y", -1),
            bw = sp.getInt("cutout_px_w", -1), bh = sp.getInt("cutout_px_h", -1),
            sw = sp.getInt("cutout_px_sw", -1), sh = sp.getInt("cutout_px_sh", -1);
        boolean ok = bw > 0;
        float scale = 1f;
        if (ok && sw > 0 && sh > 0) {
            if ((sh > sw) != (dm.heightPixels > dm.widthPixels)) ok = false;
            else if (sw != dm.widthPixels) scale = dm.widthPixels / (float) sw;
        }
        if (ok) {
            float[] g = restoreCircle(bx * scale, by * scale, bw * scale, bh * scale, density);
            setCutRaw(g[0], g[1], g[2], scale == 1f ? "cache" : "cache-scaled");
        } else {
            int sb = 0;
            int resId = getResources().getIdentifier("status_bar_height", "dimen", "android");
            if (resId > 0) sb = getResources().getDimensionPixelSize(resId);
            setCutRaw(22 * density, dm.widthPixels / 2f, sb + 6 * density, "default");
        }
    }

    /** 诊断包（MainActivity.getCutoutDebug 拼进 JSON）：壳此刻实际用的几何+来源+窗口原点偏移。壳没跑返回 null。 */
    static String debugJson() {
        FloatingShellService s = sInstance;
        if (s == null || s.drawView == null) return "null";
        return "{\"running\":" + RUNNING + ",\"src\":\"" + s.cutSource + "\",\"d\":" + s.cutD + ",\"cx\":" + s.cutCx
                + ",\"top\":" + s.cutTop + ",\"winX\":" + s.winOffX + ",\"winY\":" + s.winOffY
                + ",\"viewW\":" + s.drawView.getWidth() + ",\"viewH\":" + s.drawView.getHeight() + "}";
    }

    // ============================ 纯悬浮窗 AI 交互：原生输入条 + 无头传输（§12 / §13）============================
    // 输入 = 原生 EditText（黑底、IME 打字）；脑/传输 = 隐形 1×1 WebView 跑 chat 控制器（复用 SSE/鉴权/续连）；
    // 思考/行动/回复 = 原生胶囊状态（CapsuleView）；全程不依赖任何全屏 UI。

    // —— 原生输入条（仅输入态显示，可聚焦收键盘）——
    private void showInputInternal() {
        if (wm == null) return;
        ensureInput();
        if (inputView == null) return;
        inputEdit.setHint(inputHint());   // 输入条建一次长驻：每次拉起按当前界面语言重设
        inputShown = true;
        inputView.setVisibility(View.VISIBLE);
        try { wm.updateViewLayout(inputView, inputLp); } catch (Exception ignored) {}
        inputEdit.requestFocus();
        InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (imm != null) imm.showSoftInput(inputEdit, InputMethodManager.SHOW_IMPLICIT);
    }
    private void hideInputInternal() {
        if (inputView == null || !inputShown) return;
        inputShown = false;
        InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (imm != null && inputEdit != null) imm.hideSoftInputFromWindow(inputEdit.getWindowToken(), 0);
        inputView.setVisibility(View.GONE);
    }
    private void submitInput() {
        if (inputEdit == null) return;
        String text = inputEdit.getText() == null ? "" : inputEdit.getText().toString().trim();
        if (text.isEmpty()) { hideInputInternal(); return; }
        if (preheating) preheatDone();   // 热身没跑完用户就下拉发指令了：先收掉热身态(下面 send 会断热身流)，按用户指令走
        inputEdit.setText("");
        hideInputInternal();
        if (drawView != null) drawView.setAgentState("thinking");   // 提交 → 胶囊进思考态
        streamActive = true;                                        // 胶囊对话进行中：动画由 ClaudeStream 事件驱动
        sReplyOpenUntil = 0;                                        // 新一轮：清掉上一轮残留的回复窗时刻，别让首个操作误等
        if (stream == null) stream = new ClaudeStream(this);
        stream.send(text, new ClaudeStream.Listener() {             // 纯原生 SSE → 回调驱动胶囊（静态内部转主线程）
            @Override public void onText(String full) { FloatingShellService.onReply(full, false); }
            @Override public void onThinking() { FloatingShellService.onThinking(); }
            @Override public void onToolUse() { FloatingShellService.onToolUse(); }
            @Override public void onDone(String full) { FloatingShellService.onReply(full, true); }
            @Override public void onError(String msg) { FloatingShellService.onAgentError(msg); }
        });
    }

    private String inputHint() { return L.t(this, "让 Claude 操作手机…", "Ask Claude to use your phone…"); }

    private void ensureInput() {
        if (inputView != null) return;
        int type = Build.VERSION.SDK_INT >= 26
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
        final float density = getResources().getDisplayMetrics().density;
        // 容器拦截【上拉】手势 → 撤下输入态回待机（需求②）；其余触摸交给 EditText（打字/定位光标）。
        LinearLayout row = new LinearLayout(this) {
            private float downY;
            @Override public boolean onInterceptTouchEvent(MotionEvent ev) {
                switch (ev.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN: downY = ev.getRawY(); break;
                    case MotionEvent.ACTION_MOVE:
                        if (downY - ev.getRawY() > 36 * density) { dismissInput(); return true; }   // 上拉够 → 退回胶囊
                        break;
                }
                return false;
            }
        };
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setBackgroundColor(0x00000000);   // 透明：黑面板由胶囊画层提供，EditText 浮其上=胶囊变成输入框（§13.2②）
        int padL = Math.round(20 * density), padR = Math.round(14 * density);
        // 上 padding 压小让文本框【上边紧贴挖孔下沿】(维护者要的；原来 12dp 把文本推太靠下)；下 padding 保留、撑出面板文本区高度。
        row.setPadding(padL, Math.round(4 * density), padR, Math.round(14 * density));
        // 点输入框【外部】也撤下（NOT_TOUCH_MODAL + WATCH_OUTSIDE_TOUCH 才收得到 ACTION_OUTSIDE）。
        row.setOnTouchListener((v, ev) -> {
            if (ev.getActionMasked() == MotionEvent.ACTION_OUTSIDE) { dismissInput(); return true; }
            return false;
        });
        inputEdit = new EditText(this);
        inputEdit.setHint(inputHint());
        inputEdit.setTextColor(0xFFFFFFFF);
        inputEdit.setHintTextColor(0xFF7C7C85);
        inputEdit.setTextSize(16);
        inputEdit.setBackground(null);
        inputEdit.setPadding(0, 0, 0, 0);            // 去 EditText 默认内边距（左已由 row padL 管），文本不再被内边距下推
        inputEdit.setIncludeFontPadding(false);      // 去字体顶部额外留白，文本上边更贴挖孔下沿
        // 需求①：单行 + IME 动作=发送 → 呼出键盘的回车键直接提交，不再换行。
        inputEdit.setSingleLine(true);
        inputEdit.setMaxLines(1);
        inputEdit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        inputEdit.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        inputEdit.setOnEditorActionListener((v, actionId, ev) -> {
            if (actionId == EditorInfo.IME_ACTION_SEND
                    || (ev != null && ev.getKeyCode() == KeyEvent.KEYCODE_ENTER && ev.getAction() == KeyEvent.ACTION_DOWN)) {
                submitInput(); return true;
            }
            return false;
        });
        // 兜底：个别输入法发原始回车键事件 → 也提交。
        inputEdit.setOnKeyListener((v, keyCode, ev) -> {
            if (keyCode == KeyEvent.KEYCODE_ENTER && ev.getAction() == KeyEvent.ACTION_DOWN) { submitInput(); return true; }
            return false;
        });
        row.addView(inputEdit, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        inputView = row;
        inputLp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT, type,
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
                PixelFormat.TRANSLUCENT);   // 可聚焦（不设 NOT_FOCUSABLE）→ 才能收键盘
        inputLp.gravity = Gravity.TOP | Gravity.START;
        inputLp.x = 0;
        inputLp.y = Math.round(cutTop + cutD);   // 文本框上沿=挖孔下沿（§13.2②），叠在胶囊输入面板的文本区
        inputLp.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                | WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE;
        if (Build.VERSION.SDK_INT >= 28)
            inputLp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
        try { wm.addView(inputView, inputLp); inputView.setVisibility(View.GONE); }
        catch (Exception e) { inputView = null; }
    }
    // 点输入框外部 / 取消 → 撤下输入态、胶囊回待机。
    private void dismissInput() {
        hideInputInternal();
        if (drawView != null) drawView.setState("dormant");
    }

    // static + ctx：界面语言切换时 refreshNotification 从 Activity 侧重发同一条（PendingIntent 身份与 ctx 无关）。
    private static Notification buildOngoing(Context ctx) {
        // CLEAR_TOP：插件页压在主界面上面时光 SINGLE_TOP 不生效、会再建一个主界面（见 MainActivity.postNotif）
        Intent open = new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(ctx, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(ctx, FloatingShellService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(ctx, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(ctx, CH) : new Notification.Builder(ctx);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(L.t(ctx, "Claude 悬浮球", "Claude floating capsule"))
         .setContentText(L.t(ctx, "浮在其它应用上 · 点下方「停止」收起", "Floating over other apps · Tap “Stop” below to close"))
         .setOngoing(true).setOnlyAlertOnce(true)
         .setContentIntent(openPi)
         .addAction(new Notification.Action.Builder(
                 android.R.drawable.ic_menu_close_clear_cancel, L.t(ctx, "停止", "Stop"), stopPi).build());
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
        return b.build();
    }

    private void removeViews() {
        streamActive = false; clearTimers();
        try { if (stream != null) stream.cancel(); } catch (Exception ignored) {}
        try { if (wm != null && inputView != null) wm.removeView(inputView); } catch (Exception ignored) {}
        try {
            if (touchView != null) {
                BridgeAccessibilityService a = BridgeAccessibilityService.instance;
                if (touchViaAcc && a != null) a.removeOverlayView(touchView);
                else if (wm != null) wm.removeView(touchView);
            }
        } catch (Exception ignored) {}
        try { if (wm != null && drawView != null) wm.removeView(drawView); } catch (Exception ignored) {}
        stream = null;
        inputView = null; inputEdit = null; inputLp = null; inputShown = false;
        touchView = null; drawView = null; drawLp = null; touchLp = null;
    }

    private void stopShell() {
        RUNNING = false;
        try { getSharedPreferences("bridge", MODE_PRIVATE).edit().putBoolean("floatShellOn", false).apply(); } catch (Exception ignored) {}
        removeViews();
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
        stopSelf();
    }

    @Override public void onDestroy() {
        RUNNING = false;
        if (sInstance == this) sInstance = null;
        removeViews();
        super.onDestroy();
    }
}
