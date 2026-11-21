package com.claudebridge.app;

import android.content.Context;
import android.graphics.BlurMaskFilter;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;

import java.util.ArrayList;
import java.util.List;

/**
 * 「纯黑胶囊」悬浮态的原生 Canvas 渲染（设计文档 §13；维护者内部 P0 原型的原生移植）。
 *
 * Phase E 悬浮外壳的「脸」——离开 bridge / Agent 模式下的悬浮态：不依赖底下像素的纯黑胶囊。
 * 四态：待机/输入/思考(传送门简谐)/行动(双点心跳)/确认(✕√卡片)/回复。
 *
 * 【双窗口架构（§12.3，修「下拉抽搐」）】本视图是**全屏画层**，挂在 FLAG_NOT_TOUCHABLE 的悬浮窗里，
 *   **永不 resize**（可见胶囊绝不因窗口重排而抽搐），用【屏幕坐标】直接绘制（胶囊中心=cutoutCx、顶=cutoutTop）。
 *   触摸由 FloatingShellService 的**隐形小触层窗**捕获后经 handleTouch(e, winX, winY) 转发进来；
 *   本视图通过 TouchRegion 回调告诉 service 当前该把触层放多大（隐形 → 它 resize 也没有视觉抖动）。
 *   利用 Android「DOWN 落点窗口捕获整条手势」，待机触层只需胶囊大小即可跟手收下拉的 MOVE/UP。
 *
 * 与 P0 对应：C.* 数值照搬；绝对 px 常量(dotSize/glowScatter/卡片圆角/字号) × density（P0 在 CSS px 画、本类在 raw px 画），
 *   倍数/比例常量不缩放；发光/白点用 BlurMaskFilter + ADD（API28+ 硬件加速支持）。
 */
public class CapsuleView extends View {

    static final String[] ORDER = { "dormant", "input", "thinking", "acting", "confirm", "answering" };

    // —— P0 C.* 参数（默认照搬；橡皮泥手感本版调跟手：阻尼 1.4→1.0）——
    private float morphDur   = 0.42f;
    private float puttyMaxMul = 1.2f;     // 下拉橡皮泥拉伸上限 = 胶囊高 × 此
    private float puttyStiff = 1.0f;      // 橡皮泥阻尼（1.0 = 起手 1:1 跟手、近上限才软化；越大越费劲）
    private float capLenMul  = 3.0f;
    private float capHeightMul = 1.0f;
    private float dormantRing= 0.12f;     // 挂载待命辉光强度（×1.2，原 0.10）——由 armedGlow 渐变驱动明灭
    private float period     = 2.5f;
    private float ampMul     = 1.0f;
    private float portalR    = 0.5f;
    private float portalPow  = 1.4f;
    private float glowBase   = 0.28f;
    private float glowGain   = 0.32f;
    private float glowReach  = 0.48f;
    private float glowScatter= 11f;
    private float glowAxisPow= 1.0f;
    private float dotSize    = 4f;
    private float dotBlur    = 6f;
    private float popDur     = 0.5f;
    private float heartInterval = 1.5f;
    private float heartStrength = 0.25f;
    private float heartCore  = 0.5f;
    private float btnScale   = 1.0f;      // 确认按钮半径 = (D/2)×此；卡片圆角=按钮半径+gap、宽/高据询问文字自适应
    private float pullTrigger = 0.6f;     // 下拉触发 input 的阈值 = 胶囊高 × 此。设得比「手指拉出挖孔小触层的距离」小，
                                          // 让 MOVE 实时触发能在手指离开触层、被系统 CANCEL 之前命中（app 内拉出触层即被 CANCEL）。

    private String TEXT_ANSWER = "";   // 回复态文本（传输层流式填入）
    private String TEXT_CONFIRM = "";  // 高危动作确认文本（由真实动作填入）

    // —— 挖孔几何（真机注入，屏幕 raw px）——
    private float cutoutD = 90f, cutoutCx = 540f, cutoutTop = 12f;
    private boolean cutoutSet = false;

    private final float density;
    private float d(float v) { return v * density; }

    // —— 派生几何（每帧 computeGeom，屏幕坐标）——
    private float gD, gcx, gccy, gCapH, gCapW, gCapLeft, gCapTop, gArc, gA, gXL, gXR;

    // —— 状态机 ——
    private String sName = "dormant", sFrom = "dormant";
    private double sT0 = 0, sFromT0 = 0;
    private float[] sFromRect = null;
    private float[] curRect = null;
    private int seqToken = 0;

    // —— 橡皮泥拖拽 ——
    private boolean dragActive = false, dragSnapping = false;
    private float dragDy = 0, dragRaw = 0, dragSnapFrom = 0;
    private double dragSnapT0 = 0;

    // —— 触层尺寸协调（隐形小窗按状态 resize；service 实现）——
    public interface TouchRegion { void onTouchRegion(int x, int y, int w, int h); }
    private TouchRegion touchListener;

    // —— E2 状态协调（PhoneControlService 当协调器驱动，§12.2b）——
    // agentDriven = 真实操控活动正在驱动 HUD：思考/行动态把触层缩成 1×1，绝不截走 Claude 注入到下方 app 的点按（§12.4）。
    private boolean agentDriven = false;
    public interface ConfirmCb { void onResult(boolean confirmed); }
    private ConfirmCb confirmCb;

    // —— E2 双击唤起（§12.3）：待机双击挖孔 → 拉起 WebView 对话层（FloatingShellService 接）——
    public interface SummonListener { void onSummon(); }
    private SummonListener summonListener;
    public void setSummonListener(SummonListener l) { this.summonListener = l; }
    private double lastTapT = 0;

    // —— 胶囊挂载 Claude（维护者内部的胶囊挂载方案）：armed 正交于 sName(视觉态)/agentDriven(操作中)——
    // armed=true 即「挂载了 Claude」：挖孔中央辉光亮起(待命信号)、待命态手势(下拉呼输入/双击打断/连点5卸载)激活。
    // armed=false 即「空壳」：无辉光、触层缩 1×1 不响应任何直接触摸（挂载只能从 bridge 内拖菊花）。
    private boolean armed = false;
    private float armedGlow = 0f, armedGlowTarget = 0f;     // 辉光渐变(0..1)：挂载渐入亮、卸载渐暗灭
    private float dropHintAmt = 0f, dropHintTarget = 0f;    // 进判定区「变大」渐变(0..1，吸纳预备)
    private double lastDrawT = 0;                           // 帧间隔，驱动上面两个渐变
    private static final float ARMED_FADE = 0.5f, HINT_FADE = 0.16f;   // 渐变时长(秒)
    public interface InterruptListener { void onInterrupt(); }   // 双击=打断当前进程
    public interface UnmountListener  { void onUnmount(); }      // 连点 5 次=卸载回空壳
    private InterruptListener interruptListener;
    private UnmountListener unmountListener;
    public void setInterruptListener(InterruptListener l) { this.interruptListener = l; }
    public void setUnmountListener(UnmountListener l) { this.unmountListener = l; }
    // 连点判定：延迟 TAP_WINDOW 后按累计次数分流（2=打断 / 5=卸载），避免双击在去往连点5途中被提前触发。
    private int tapBurst = 0;
    private Runnable tapJudge;
    private static final long TAP_WINDOW_MS = 360;

    /** 挂载/卸载：驱动挖孔辉光渐入/渐出 + 触层激活/穿透。 */
    public void setArmed(boolean a) {
        if (armed == a) return;
        armed = a;
        armedGlowTarget = a ? 1f : 0f;
        emitTouchRegion();   // 空壳→1×1 穿透；待命→正常热区
        kick();
    }
    public boolean isArmed() { return armed; }
    /** 拖菊花进/出判定区：胶囊「变大」吸纳预备（渐变）。 */
    public void setDropHint(boolean on) { dropHintTarget = on ? 1f : 0f; kick(); }

    // —— Paints ——
    private final Paint pBlack = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pGlow  = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pDot   = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pText  = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pWhite = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path tmpPath = new Path();
    private final RectF tmpRect = new RectF();
    private final RectF tmpArcRect = new RectF();
    private final float[] tmpCouple = new float[2];
    private final float[] tmpActingDots = new float[3];
    private final float[] tmpCornerRadii = new float[8];
    private final float[] renderRect = new float[6];
    private final float[] shapeFromRect = new float[6];
    private final float[] shapeToRect = new float[6];
    private final Matrix shaderMatrix = new Matrix();
    private final PorterDuffXfermode addXfermode = new PorterDuffXfermode(PorterDuff.Mode.ADD);
    private final RadialGradient[] dotBloomShaders = new RadialGradient[101];
    private final BlurMaskFilter glowHaloFilter;
    private final BlurMaskFilter glowCoreFilter;
    private List<String> cachedAnswerLines;
    private String cachedAnswerText;
    private float cachedAnswerWidth = -1;
    private ConfirmCard cachedConfirmCard;
    private String cachedConfirmText;
    private int cachedConfirmScreenW;
    private float cachedConfirmD, cachedConfirmCx, cachedConfirmTop;

    private final Handler handler = new Handler(Looper.getMainLooper());

    public CapsuleView(Context ctx) {
        super(ctx);
        density = getResources().getDisplayMetrics().density;
        glowHaloFilter = new BlurMaskFilter(d(glowScatter), BlurMaskFilter.Blur.NORMAL);
        glowCoreFilter = new BlurMaskFilter(Math.max(0.5f, d(glowScatter) * 0.5f), BlurMaskFilter.Blur.NORMAL);
        for (int i = 0; i < dotBloomShaders.length; i++) {
            float stop = Math.max(0.001f, Math.min(0.999f, i / 100f));
            dotBloomShaders[i] = new RadialGradient(0, 0, 1,
                    new int[] { Color.rgb(228, 240, 255), Color.TRANSPARENT },
                    new float[] { stop, 1f }, Shader.TileMode.CLAMP);
        }
        pBlack.setColor(Color.BLACK);
        pText.setColor(Color.WHITE);
        sT0 = now();
        // 画层全屏：用默认硬件加速（BlurMaskFilter 在 API28+ 硬件层正常；目标机三星 One UI API30+）。
        // 不再用软件层——全屏软件栅化太重；也不再 setLayerType。
    }

    public void setTouchRegionListener(TouchRegion r) { this.touchListener = r; }

    // #166：触层借无障碍高层级 overlay 时 = true → 待机/下拉热区精准卡挖孔一圈（状态栏内也能收触摸）；
    // 普通 overlay 回退 = false → 热区从挖孔向下延伸越过状态栏（挖孔正上点不到）。
    private boolean tightHotzone = false;
    public void setTightHotzone(boolean t) { this.tightHotzone = t; emitTouchRegion(); }

    /** 注入真机挖孔几何（屏幕 raw px，已含三星竖条→真圆还原，见 FloatingShellService）。 */
    public void setCutout(float D, float cx, float top) {
        this.cutoutD = D; this.cutoutCx = cx; this.cutoutTop = top; this.cutoutSet = true;
        emitTouchRegion();
        kick();
    }

    private int screenW() { return getResources().getDisplayMetrics().widthPixels; }
    private static double now() { return SystemClock.uptimeMillis() / 1000.0; }

    // ============================ 小工具 ============================
    private static float clamp(float v, float a, float b) { return v < a ? a : (v > b ? b : v); }
    private static float lerp(float a, float b, float t) { return a + (b - a) * t; }
    private static float easeOut(float u) { return 1 - (float) Math.pow(1 - u, 3); }
    private static float easeInOut(float u) {
        u = clamp(u, 0, 1);
        return u < 0.5f ? 4*u*u*u : 1 - (float) Math.pow(-2*u + 2, 3) / 2;
    }
    private static float smooth(float u) { u = clamp(u, 0, 1); return u*u*(3 - 2*u); }
    // 线性逼近目标（每帧 step）：驱动 armedGlow / dropHintAmt 的渐入渐出。
    private static float approach(float v, float target, float step) {
        if (v < target) return Math.min(target, v + step);
        if (v > target) return Math.max(target, v - step);
        return v;
    }

    private void roundRectPath(Path p, float x, float y, float w, float h, float r) {
        r = Math.min(r, Math.min(w/2, h/2));
        p.reset();
        tmpRect.set(x, y, x + w, y + h);
        p.addRoundRect(tmpRect, r, r, Path.Direction.CW);
    }
    // 上下圆角分开的圆角矩形（输入态用：顶角=0 画到屏顶、由屏幕物理圆角天然裁圆；底角自带 90° 圆角）。
    private void pathTopBot(Path p, float x, float y, float w, float h, float rTop, float rBot) {
        float lim = Math.min(Math.abs(w)/2, Math.abs(h)/2);
        rTop = clamp(rTop, 0, lim); rBot = clamp(rBot, 0, lim);
        p.reset();
        tmpRect.set(x, y, x + w, y + h);
        tmpCornerRadii[0] = rTop;
        tmpCornerRadii[1] = rTop;
        tmpCornerRadii[2] = rTop;
        tmpCornerRadii[3] = rTop;
        tmpCornerRadii[4] = rBot;
        tmpCornerRadii[5] = rBot;
        tmpCornerRadii[6] = rBot;
        tmpCornerRadii[7] = rBot;
        p.addRoundRect(tmpRect, tmpCornerRadii, Path.Direction.CW);
    }
    // 输入态文本框底 y：文本框上沿=挖孔下沿(cutoutTop+D)，再加一行输入高度。
    private float inputBottomY() { return cutoutTop + cutoutD + d(46); }

    // ============================ 几何（§13.1，屏幕坐标）============================
    private void computeGeom() {
        gD = cutoutD;
        gcx = cutoutCx;          // 全屏画层：直接屏幕坐标
        gccy = cutoutTop + gD / 2;   // 挖孔中心（真实摄像头位置，不随「变大」移动）
        // 进判定区「变大」：胶囊轮廓以挖孔中心对称胀大、挖孔圆 gD 不变；hint=1（无 dropHint）时与原几何完全一致。
        float hint = 1f + 0.16f * dropHintAmt;
        gCapH = gD * capHeightMul * hint;
        gCapW = gD * capLenMul * hint;
        gCapTop = gccy - gCapH / 2;   // hint=1 → = cutoutTop（不变量：上边贴挖孔顶）
        gArc = (gCapW - gCapH) / 2;
        gA = gArc * ampMul;
        gCapLeft = gcx - gCapW / 2;
        gXL = gcx - gArc; gXR = gcx + gArc;
    }

    // ============================ 挖孔发光弧 ============================
    private void drawCutoutGlow(Canvas c, float leftI, float rightI) {
        final float r = gD / 2; final int N = 16;
        final float lwHalo = Math.max(d(2), gD * 0.10f), lwCore = Math.max(d(1.2f), gD * 0.05f);
        pGlow.setStyle(Paint.Style.STROKE);
        pGlow.setStrokeCap(Paint.Cap.ROUND);
        pGlow.setXfermode(addXfermode);
        tmpRect.set(gcx - r, gccy - r, gcx + r, gccy + r);
        for (int side = 0; side < 2; side++) {
            double a0 = side == 0 ? -Math.PI / 2 : Math.PI / 2;
            double a1 = side == 0 ? Math.PI / 2 : Math.PI * 1.5;
            float inten = side == 0 ? rightI : leftI;
            if (inten <= 0.002f) continue;
            for (int i = 0; i < N; i++) {
                double t0 = a0 + (a1 - a0) * i / N, t1 = a0 + (a1 - a0) * (i + 1) / N;
                float fall = (float) Math.pow(Math.abs(Math.cos((t0 + t1) / 2)), glowAxisPow);
                float a = clamp(inten * fall, 0, 1);
                if (a <= 0.004f) continue;
                float startDeg = (float) Math.toDegrees(t0), sweepDeg = (float) Math.toDegrees(t1 - t0);
                pGlow.setMaskFilter(glowHaloFilter);
                pGlow.setStrokeWidth(lwHalo);
                pGlow.setColor(Color.argb((int) (a * 0.5f * 255), 190, 220, 255));
                c.drawArc(tmpRect, startDeg, sweepDeg, false, pGlow);
                pGlow.setMaskFilter(glowCoreFilter);
                pGlow.setStrokeWidth(lwCore);
                pGlow.setColor(Color.argb((int) (a * 255), 255, 255, 255));
                c.drawArc(tmpRect, startDeg, sweepDeg, false, pGlow);
            }
        }
        pGlow.setMaskFilter(null);
        pGlow.setXfermode(null);
    }

    // ============================ 白点 ============================
    private void drawDot(Canvas c, float x, float y, float core, float bloom, float alpha, float beat) {
        if (alpha <= 0.002f) return;
        float a = Math.min(1, alpha);
        float b = Math.max(0, beat);
        float cr = core * (1 + b * heartCore);
        pDot.setXfermode(addXfermode);
        if (bloom > 0 || b > 0) {
            float rr = cr + bloom * (1 + b * 1.5f);
            float ga = Math.min(1, a * (0.42f + b * 0.8f));
            float stop = clamp(cr * 0.7f / Math.max(0.1f, rr), 0, 0.999f);
            RadialGradient shader = dotBloomShaders[Math.round(stop * 100)];
            shaderMatrix.setScale(Math.max(0.1f, rr), Math.max(0.1f, rr));
            shaderMatrix.postTranslate(x, y);
            shader.setLocalMatrix(shaderMatrix);
            pDot.setShader(shader);
            pDot.setAlpha((int) (ga * 255));
            c.drawCircle(x, y, rr, pDot);
            pDot.setShader(null);
            pDot.setAlpha(255);
        }
        pDot.setColor(Color.argb((int) (a * 255), 255, 255, 255));
        c.drawCircle(x, y, cr, pDot);
        pDot.setXfermode(null);
    }

    private float[] couple(float dotX) {
        float reach = glowReach * gD;
        float bumpL = (float) Math.exp(-Math.pow((dotX - (gcx - gD/2)) / reach, 2));
        float bumpR = (float) Math.exp(-Math.pow((dotX - (gcx + gD/2)) / reach, 2));
        tmpCouple[0] = glowBase + glowGain * bumpL;
        tmpCouple[1] = glowBase + glowGain * bumpR;
        return tmpCouple;
    }
    private float portalAlpha(float dotX) {
        float ax = Math.abs(dotX - gcx);
        float rp = portalR * gD;
        if (ax >= rp) return 1;
        return (float) Math.pow(smooth(ax / rp), portalPow);
    }
    private float[] actingDots(float elapsed) {
        float u = clamp(elapsed / popDur, 0, 1);
        float off = lerp(0, gArc, easeOut(u));
        float beat = 0;
        if (elapsed > popDur) {
            float ph = ((elapsed - popDur) % heartInterval) / heartInterval;
            beat = (float) (heartStrength * Math.exp(-Math.pow((ph - 0.18f) / 0.13f, 2)));
        }
        tmpActingDots[0] = gcx - off;
        tmpActingDots[1] = gcx + off;
        tmpActingDots[2] = beat;
        return tmpActingDots;
    }

    // ============================ 状态形变（容器矩形 {x,y,w,h,r}）============================
    private float[] shapeOf(String name, float[] out) {
        if (name.equals("input")) {
            // 全屏宽顶部面板：画到屏顶(y≈0)满宽 → 顶部两角由屏幕物理圆角天然裁圆（rTop=0）；
            // 只画底部两角的 90° 圆角(rBot)。上半部分即状态栏区，文本框上沿对齐挖孔下沿。
            setRect(out, 0, -d(2), screenW(), inputBottomY() + d(2), 0, d(26));
            return out;
        }
        if (name.equals("answering")) {
            float w = Math.min(screenW() - d(24), d(320));
            float h = Math.max(gCapH, gD + d(18) + answerLines().size() * d(21) + d(16));
            setRect(out, gcx - w/2, gCapTop, w, h, d(22), d(22));
            return out;
        }
        if (name.equals("confirm")) {
            ConfirmCard cc = confirmCard();
            setRect(out, cc.left, cc.top, cc.w, cc.h, cc.rc, cc.rc);
            return out;   // 居中小卡片（同输出态/回复卡）：四角均匀圆角
        }
        setRect(out, gCapLeft, gCapTop, gCapW, gCapH, gCapH/2, gCapH/2);
        return out;
    }
    private void setRect(float[] out, float x, float y, float w, float h, float rt, float rb) {
        out[0] = x; out[1] = y; out[2] = w; out[3] = h; out[4] = rt; out[5] = rb;
    }
    private float[] lerpRect(float[] a, float[] b, float u, float[] out) {
        for (int i = 0; i < 6; i++) out[i] = lerp(a[i], b[i], u);
        return out;
    }

    private float puttyDy(float raw) {
        float maxPx = gCapH * puttyMaxMul;
        return (float) (maxPx * Math.tanh(Math.max(0, raw) / (maxPx * puttyStiff)));
    }
    private void puttyPath(Path p, float dy) {
        float cx = gcx, topY = gCapTop, capBot = topY + gCapH, rTop = gCapH/2, halfTop = gCapW/2;
        float s = Math.max(0, dy), botY = capBot + s;
        float frac = Math.min(1, s / (gCapH * puttyMaxMul));
        float halfBot = halfTop * (1 - 0.10f * frac);
        float yTop = topY + rTop, yBot = botY - rTop, my = (yTop + yBot) / 2;
        p.reset();
        p.moveTo(cx - halfTop, yTop);
        p.arcTo(rectFor(cx - halfTop, topY, cx - halfTop + 2*rTop, topY + 2*rTop), 180, 90, false);
        p.lineTo(cx + halfTop - rTop, topY);
        p.arcTo(rectFor(cx + halfTop - 2*rTop, topY, cx + halfTop, topY + 2*rTop), 270, 90, false);
        p.cubicTo(cx + halfTop, my, cx + halfBot, my, cx + halfBot, yBot);
        p.arcTo(rectFor(cx + halfBot - 2*rTop, botY - 2*rTop, cx + halfBot, botY), 0, 90, false);
        p.lineTo(cx - halfBot + rTop, botY);
        p.arcTo(rectFor(cx - halfBot, botY - 2*rTop, cx - halfBot + 2*rTop, botY), 90, 90, false);
        p.cubicTo(cx - halfBot, my, cx - halfTop, my, cx - halfTop, yTop);
        p.close();
    }
    private RectF rectFor(float l, float t, float r, float b) {
        tmpArcRect.set(l, t, r, b);
        return tmpArcRect;
    }

    // ============================ 渲染 ============================
    @Override protected void onDraw(Canvas c) {
        double t = now();
        if (!cutoutSet) return;
        // 渐变推进（armed 辉光 / dropHint 变大）：按帧间隔线性逼近目标（在 computeGeom 前更新，dropHintAmt 影响几何）。
        float dt = (float) Math.max(0, Math.min(0.05, lastDrawT > 0 ? t - lastDrawT : 0));
        lastDrawT = t;
        armedGlow   = approach(armedGlow,   armedGlowTarget, dt / ARMED_FADE);
        dropHintAmt = approach(dropHintAmt, dropHintTarget,  dt / HINT_FADE);
        computeGeom();

        // 回弹结束判定【提前到算 dragging 之前】：否则回弹完成那一帧 dragging 仍为 true，会走橡皮泥分支、漏掉辉光，
        // 紧接着 needsAnimation()=false 停止重绘 → 辉光定格在「没画」= 下拉后辉光消失、看着像卸载（armed 其实没变）。
        if (dragSnapping && (t - dragSnapT0) / 0.3 >= 1) { dragSnapping = false; dragDy = 0; }
        boolean dragging = dragActive || dragSnapping;
        float tp; float[] rect; Path path = tmpPath;
        if (dragging) {
            float dy = currentDragDy(t);
            setRect(renderRect, gCapLeft, gCapTop, gCapW, gCapH + Math.max(0, dy), gCapH/2, gCapH/2);
            rect = renderRect;
            puttyPath(path, dy);
            tp = 1;
        } else {
            tp = easeInOut(clamp((float) (t - sT0) / morphDur, 0, 1));
            float[] fromR = sFromRect != null ? sFromRect : shapeOf(sFrom, shapeFromRect);
            rect = lerpRect(fromR, shapeOf(sName, shapeToRect), tp, renderRect);
            pathTopBot(path, rect[0], rect[1], rect[2], rect[3], rect[4], rect[5]);
        }
        curRect = rect;

        // 大卡片（输入/确认/回复）时，状态栏整条铺全宽黑条遮盖：否则卡片只盖中间、系统时钟/图标从
        // 两侧露出 app 背景 → 显乱（系统状态栏在更高窗口层、盖不到它上面，只能把它背景统一成黑）。
        float coverA = dragging ? 0 : lerp(needsStatusCover(sFrom) ? 1 : 0, needsStatusCover(sName) ? 1 : 0, tp);
        if (coverA > 0.01f) {
            pBlack.setAlpha((int) (Math.min(1, coverA) * 255));
            c.drawRect(0, 0, screenW(), Math.max(statusBarH(), cutoutTop + cutoutD + d(2)), pBlack);
            pBlack.setAlpha(255);
        }

        pBlack.setColor(Color.BLACK);   // 保险：卡片永远不透明黑（防 paint 残留 alpha 把卡片画成半透）
        c.drawPath(path, pBlack);

        // 挂载待命辉光（§3）：挖孔中央白环 = 「挂载了 Claude」的唯一视觉信号。armedGlow 由 setArmed 渐变驱动：
        // 挂载渐入亮起、卸载渐暗消失。只在待命态(dormant，非拖拽)显示——操作态(思考/行动)有自身视觉、不叠这圈。
        if (sName.equals("dormant") && !dragging && armedGlow > 0.002f) {
            c.save(); c.clipPath(path);
            pWhite.setStyle(Paint.Style.STROKE); pWhite.setStrokeWidth(d(1));
            pWhite.setColor(Color.argb((int) (dormantRing * armedGlow * 255), 255, 255, 255));
            c.drawCircle(gcx, gccy, gD/2, pWhite);
            c.restore();
        }

        if (!dragging) {
            c.save(); c.clipPath(path);
            // 行动态→确认态：走【统一演化】（双点移动+长大+morph 成毛玻璃光斑），不走通用交叉淡入淡出，
            // 否则会是「双点先淡出消失、光斑再淡入突现」的切换感（维护者指出的问题）。
            if (tp < 1 && sFrom.equals("acting") && sName.equals("confirm")) {
                drawActingToConfirm(c, (float)(t - sT0), tp);
            } else {
                if (tp < 1 && !sFrom.equals(sName)) drawContent(c, sFrom, rect, (float)(t - sFromT0), 1 - tp);
                drawContent(c, sName, rect, (float)(t - sT0), tp);
            }
            c.restore();
        }

        if (needsAnimation(t)) postInvalidateOnAnimation();
    }

    private boolean needsAnimation(double t) {
        if (dragActive || dragSnapping) return true;
        if (sName.equals("thinking") || sName.equals("acting") || sName.equals("input")) return true;
        if (armedGlow != armedGlowTarget || dropHintAmt != dropHintTarget) return true;   // 辉光/变大渐变中
        if ((t - sT0) < morphDur + 0.05) return true;
        return false;
    }

    // 任何态都【不再】单独黑化状态栏（维护者要求）：输入态满宽面板形变填满顶部不需要；确认/回复都是居中小卡、
    // 用纯窗口、状态栏原样透出。保留此钩子（恒 false）以便将来需要时单点开启，不必再改 coverA 逻辑。
    private boolean needsStatusCover(String s) { return false; }
    // 状态栏高度（遮盖黑条的下沿）；读不到则用挖孔下沿兜底。
    private int statusBarH() {
        int id = getResources().getIdentifier("status_bar_height", "dimen", "android");
        return id > 0 ? getResources().getDimensionPixelSize(id) : Math.round(cutoutTop + cutoutD + d(8));
    }

    private void drawContent(Canvas c, String name, float[] R, float el, float ap) {
        if (ap <= 0.004f) return;
        switch (name) {
            case "thinking": {
                float dotX = gcx - gA * (float) Math.cos((2*Math.PI/period) * el);
                float[] li = couple(dotX);
                drawCutoutGlow(c, li[0]*ap, li[1]*ap);
                drawDot(c, dotX, gccy, d(dotSize), d(dotBlur), portalAlpha(dotX)*ap, 0);
                break;
            }
            case "acting": {
                float[] dd = actingDots(el);
                drawCutoutGlow(c, glowBase*ap, glowBase*ap);
                drawDot(c, dd[0], gccy, d(dotSize), d(dotBlur), 0.95f*ap, dd[2]);
                drawDot(c, dd[1], gccy, d(dotSize), d(dotBlur), 0.95f*ap, dd[2]);
                break;
            }
            case "confirm": {
                // 终态/从非 acting 进入：直接画最终光斑+文字（整体按 ap 淡入）。acting→confirm 的演化见 drawActingToConfirm。
                ConfirmCard cc = confirmCard();
                drawConfirmBlob(c, cc.btnLX, cc.btnCY, cc.btnR, true, 1f, ap);   // 背景光斑（在文字后面）
                drawConfirmBlob(c, cc.btnRX, cc.btnCY, cc.btnR, false, 1f, ap);
                pText.setTextSize(d(15)); pText.setTextAlign(Paint.Align.CENTER);
                pText.setColor(Color.argb((int) (ap * 255), 255, 255, 255));
                pText.setShadowLayer(d(4), 0, d(1), Color.argb((int) (ap * 210), 0, 0, 0));  // 深色描边：压在白光斑上也清晰
                Paint.FontMetrics fm = pText.getFontMetrics();
                for (int i = 0; i < cc.lines.size(); i++)
                    c.drawText(cc.lines.get(i), gcx, cc.textTop + i * d(21) - fm.ascent, pText);
                pText.clearShadowLayer();
                pText.setTextAlign(Paint.Align.LEFT); pText.setColor(Color.WHITE);
                break;
            }
            case "input":
                // 文本/占位/光标全由原生 EditText（FloatingShellService 透明叠在面板文本区）显示；此处只保留黑面板（onDraw 已画）。
                break;
            case "answering": {
                List<String> lines = answerLines();
                pText.setTextSize(d(14)); pText.setTextAlign(Paint.Align.LEFT);
                pText.setColor(Color.argb((int) (ap * 255), 255, 255, 255));
                Paint.FontMetrics fm = pText.getFontMetrics();
                for (int i = 0; i < lines.size(); i++) {
                    float top = R[1] + gD + d(14) + i * d(21);
                    c.drawText(lines.get(i), R[0] + d(18), top - fm.ascent, pText);
                }
                break;
            }
            default: break;
        }
    }

    // 行动态→确认态【统一演化】：两个白点一边【移动】到光斑位置、一边【长大】、一边从实心点【morph 成毛玻璃团】，
    // ×/√ 与询问文字后半程浮现。m=0→1。整段是【一个连续元素】的演化，不是「双点淡出 + 光斑淡入」的切换。
    private void drawActingToConfirm(Canvas c, float el, float m) {
        ConfirmCard cc = confirmCard();
        float glow = glowBase * (1 - m);                 // 残余挖孔辉光：起点像 acting，终点无
        if (glow > 0.002f) drawCutoutGlow(c, glow, glow);
        float bxL = lerp(gcx - gArc, cc.btnLX, m);       // 位置：acting 双点 → 光斑左右位（边移边分开）
        float bxR = lerp(gcx + gArc, cc.btnRX, m);
        float byy = lerp(gccy, cc.btnCY, m);             // 竖直：挖孔中心 → 内容区中心（往下落）
        float r   = lerp(d(dotSize), cc.btnR, m);        // 半径：实心点 → 光斑（长大）
        float frost = clamp((m - 0.12f) / 0.66f, 0, 1);  // 实心点 → 毛玻璃 的融合度（中段完成）
        float symA  = clamp((m - 0.5f) / 0.5f, 0, 1);    // 黑符号后半程浮现
        drawEvolvingBlob(c, bxL, byy, r, true,  symA, frost);
        drawEvolvingBlob(c, bxR, byy, r, false, symA, frost);
        if (m > 0.02f) {                                  // 询问文字随 m 淡入（贴挖孔下沿）
            pText.setTextSize(d(15)); pText.setTextAlign(Paint.Align.CENTER);
            pText.setColor(Color.argb((int) (m * 255), 255, 255, 255));
            pText.setShadowLayer(d(4), 0, d(1), Color.argb((int) (m * 210), 0, 0, 0));
            Paint.FontMetrics fm = pText.getFontMetrics();
            for (int i = 0; i < cc.lines.size(); i++)
                c.drawText(cc.lines.get(i), gcx, cc.textTop + i * d(21) - fm.ascent, pText);
            pText.clearShadowLayer();
            pText.setTextAlign(Paint.Align.LEFT); pText.setColor(Color.WHITE);
        }
    }

    // 演化中的单个元素：实心柔白点(frost→0 主导，淡出) 叠 毛玻璃团(frost→1 主导，淡入)，同位同径 → 看着是「点融成毛玻璃」。
    private void drawEvolvingBlob(Canvas c, float x, float y, float r, boolean isCross, float symA, float frost) {
        if (frost < 0.999f) {                            // 实心柔白点（随 frost 淡出）
            pDot.setXfermode(null); pDot.setShader(null); pDot.setStyle(Paint.Style.FILL);
            RadialGradient shader = dotBloomShaders[72];
            shaderMatrix.setScale(Math.max(1f, r), Math.max(1f, r));
            shaderMatrix.postTranslate(x, y);
            shader.setLocalMatrix(shaderMatrix);
            pDot.setShader(shader);
            pDot.setAlpha((int) ((1f - frost) * 255));
            c.drawCircle(x, y, r * 0.9f, pDot);
            pDot.setShader(null); pDot.setAlpha(255); pDot.setColor(Color.WHITE);
        }
        if (frost > 0.001f) drawConfirmBlob(c, x, y, r, isCross, symA, frost);   // 毛玻璃团（随 frost 淡入，含 ×/√）
    }

    // 确认态「老式印刷半调网点 + 内嵌黑色图案」：45° 网屏上的白点，点径按到中心径向衰减（中心大点近相接 → 边缘缩没）
    // = 网点圆盘，有印刷质感；黑 ×/√ 用「卡片黑镂空」从网点盘里抠出（更像印刷套版）。symA=黑符号浮现度(0..1)。
    private void drawConfirmBlob(Canvas c, float x, float y, float r, boolean isCross, float symA, float alpha) {
        if (alpha <= 0.004f || r <= 0.5f) return;
        // ① 半调网点圆盘（老式印刷质感）：45° 网屏方格，每格一白点，点径 = maxDot × 径向衰减（中心1→边缘0）。
        //    【必须重置 pDot 全状态】否则上一帧残留的 maskfilter/近零 alpha 会毁掉网点（真机实证类似 bug）。
        pDot.setXfermode(null); pDot.setShader(null); pDot.setMaskFilter(null); pDot.setStyle(Paint.Style.FILL);
        pDot.setColor(Color.argb((int) (alpha * 255), 214, 214, 214));   // 网点不纯白、稍发灰
        float cell = Math.max(d(2.1f), r * 0.0723f);  // 网点间距（在减半基础上再缩 15%=更密）
        float maxDot = cell * 0.54f;                  // 中心最大点半径（≈相接）
        int n = (int) Math.ceil(r / cell) + 1;
        c.save();
        c.rotate(45f, x, y);                          // 45° 网屏 = 最像老式印刷
        for (int iy = -n; iy <= n; iy++) {
            for (int ix = -n; ix <= n; ix++) {
                float dx = ix * cell, dy = iy * cell;
                float tt = (float) Math.hypot(dx, dy) / r;
                if (tt >= 1f) continue;
                float dr = maxDot * (float) Math.pow(1f - tt, 0.85f);   // 中心大 → 边缘缩没
                if (dr >= 0.4f) c.drawCircle(x + dx, y + dy, dr, pDot);
            }
        }
        c.restore();
        // ② 内嵌黑色 ×/√：用【卡片黑】把网点抠掉 → 黑色符号从网点盘里镂空出来（印刷套版感），随 symA 浮现。
        if (symA > 0.01f) {
            float s = r * 0.36f;
            pWhite.setStyle(Paint.Style.STROKE);
            pWhite.setStrokeWidth(Math.max(d(8f), s * 0.5f));    // 够粗才抠得出清晰符号
            pWhite.setStrokeCap(Paint.Cap.ROUND); pWhite.setStrokeJoin(Paint.Join.ROUND);
            pWhite.setColor(Color.argb((int) (alpha * symA * 255), 0, 0, 0));   // 卡片黑：镂空网点
            tmpPath.reset();
            if (isCross) {
                tmpPath.moveTo(x - s, y - s); tmpPath.lineTo(x + s, y + s);
                tmpPath.moveTo(x + s, y - s); tmpPath.lineTo(x - s, y + s);
            } else {
                tmpPath.moveTo(x - s, y); tmpPath.lineTo(x - s*0.2f, y + s*0.85f); tmpPath.lineTo(x + s*1.05f, y - s*0.75f);
            }
            c.drawPath(tmpPath, pWhite);
            pWhite.setStyle(Paint.Style.FILL); pWhite.setColor(Color.WHITE);
        }
        pDot.setColor(Color.WHITE);
    }

    // 通用中文折行：超 maxW 断行，支持显式 \n。
    // 界面语言为英文时按词断行：断点落在拉丁单词中间就把整个词挪到下一行（中文等 CJK 字符之间照旧逐字断，
    // 英文界面里显示的中文回复不会因为「往回找空格」留下大段空白）；行尾空格去掉、行首不留空格。
    // 中文界面逐字断行、与原先完全一致。
    private List<String> wrap(String text, float maxW, float textSize) {
        pText.setTextSize(textSize);
        final boolean words = L.en(getContext());
        List<String> out = new ArrayList<>();
        for (String paragraph : text.split("\\n", -1)) {
            if (paragraph.isEmpty()) { out.add(""); continue; }
            int start = 0;
            while (start < paragraph.length()) {
                int count = pText.breakText(paragraph, start, paragraph.length(), true, maxW, null);
                if (count <= 0) count = 1;
                int end = Math.min(paragraph.length(), start + count);
                if (!words) {
                    out.add(paragraph.substring(start, end));
                    start = end;
                    continue;
                }
                if (end < paragraph.length() && wordChar(paragraph.charAt(end - 1)) && wordChar(paragraph.charAt(end))) {
                    int ws = end - 1;                                   // 被截断那个词的词首
                    while (ws > start && wordChar(paragraph.charAt(ws - 1))) ws--;
                    int prev = ws;
                    while (prev > start && paragraph.charAt(prev - 1) == ' ') prev--;
                    if (prev > start) end = ws;                         // 一整行放不下一个词时才在词中硬断
                }
                int le = end;
                while (le > start && paragraph.charAt(le - 1) == ' ') le--;
                out.add(paragraph.substring(start, le));
                start = end;
                while (start < paragraph.length() && paragraph.charAt(start) == ' ') start++;   // 行首不留空格
            }
        }
        if (out.isEmpty()) out.add("");
        return out;
    }
    /** 英文断词用：非空白且不属于 CJK 区段（U+2E80 起）的字符算「词内字符」。 */
    private static boolean wordChar(char c) { return c > ' ' && c < 0x2E80; }
    private List<String> answerLines() {
        float width = Math.min(screenW() - d(24), d(320)) - d(36);
        if (cachedAnswerLines != null && TEXT_ANSWER.equals(cachedAnswerText) && width == cachedAnswerWidth) {
            return cachedAnswerLines;
        }
        List<String> all = wrap(TEXT_ANSWER, width, d(14));
        final int max = 12;   // 回复态最多 12 行（保留尾部=最新流式内容），防长回复把药丸撑满屏
        cachedAnswerLines = all.size() > max
                ? new ArrayList<>(all.subList(all.size() - max, all.size()))
                : all;
        cachedAnswerText = TEXT_ANSWER;
        cachedAnswerWidth = width;
        return cachedAnswerLines;
    }

    // ============================ 确认卡片自适应几何（§13.2⑥，圆角与按钮同心等距）============================
    private static class ConfirmCard {
        float left, top, w, h, rc, btnR, btnCY, btnLX, btnRX, textTop;
        List<String> lines;
    }
    // 圆角矩形卡片：圆角 rc = 按钮半径 R + 恒定间距 gap → 顶部两角的弧心 = 左右按钮中心、全程等距（共用圆心）。
    // 宽度 hug「询问内容」文字（min 保证两按钮落顶角且避开中央挖孔、max 后换行）；高度随行数增长。
    private ConfirmCard confirmCard() {
        float D = cutoutD, cx = cutoutCx, top = cutoutTop;
        int widthPx = screenW();
        if (cachedConfirmCard != null
                && TEXT_CONFIRM.equals(cachedConfirmText)
                && cachedConfirmScreenW == widthPx
                && cachedConfirmD == D && cachedConfirmCx == cx && cachedConfirmTop == top) {
            return cachedConfirmCard;
        }
        float sidePad = d(16), botPad = d(16), lineH = d(21);
        // 固定宽（同回复态）；文字紧贴挖孔下沿。
        float w = Math.min(widthPx - d(24), d(320));
        pText.setTextSize(d(15));
        List<String> lines = wrap(TEXT_CONFIRM, w - 2 * sidePad, d(15));
        float textTop = top + D + d(6);                             // 文字紧贴挖孔下方
        // 卡片高度【纯按文字撑】（同回复态：挖孔带 + 文字行 + 下余量）；光斑绝不参与撑高、绝不撑大卡片。
        float cardH = (textTop + lines.size() * lineH + botPad) - top;
        float cardBottom = top + cardH;
        // 光斑当背景、画在文字后面：竖直居中于内容区(挖孔下方)、铺左右半；半径【适应卡片】(不超内容区高 → 永不撑大卡)。
        float contentTop = top + D;
        float blobCY = (contentTop + cardBottom) / 2f;
        float blobR = Math.min(w * 0.22f, (cardBottom - contentTop) * 0.60f);
        float blobOff = w * 0.26f;
        ConfirmCard cc = new ConfirmCard();
        cc.left = cx - w / 2; cc.top = top; cc.w = w; cc.rc = d(22);   // 居中、四角均匀圆角（同回复态）
        cc.btnR = blobR; cc.btnCY = blobCY; cc.btnLX = cx - blobOff; cc.btnRX = cx + blobOff;  // btn* 复用为光斑
        cc.textTop = textTop; cc.h = cardH;
        cc.lines = lines;
        cachedConfirmCard = cc;
        cachedConfirmText = TEXT_CONFIRM;
        cachedConfirmScreenW = widthPx;
        cachedConfirmD = D; cachedConfirmCx = cx; cachedConfirmTop = top;
        return cc;
    }

    // ============================ 触层尺寸（隐形小窗按状态 resize）============================
    // 屏幕坐标矩形。待机/思考/行动=胶囊+余量（下拉靠窗口捕获跟手，无需放大）；输入=输入条；确认/回复=卡片。
    private int[] touchRegion(String name) {
        // 空壳（未挂载 Claude）：触层缩 1×1 全穿透——不响应任何直接触摸，挂载只能从 bridge 内拖菊花。
        if (!armed) return new int[] { 0, 0, 1, 1 };
        // 输入态：交互全交给叠在面板上的原生 EditText（+ 点外部 ACTION_OUTSIDE 撤下），触层缩 1×1 不抢手势。
        if (name.equals("input")) return new int[] { 0, 0, 1, 1 };
        // 操控中：
        // · 行动态 acting（Claude 正在注入点按/手势）→ 触层缩 1×1【完全穿透】，绝不截走 Claude 注入到下方 app 的点按
        //   （维护者要的「操作不点到胶囊」；注入手势都发生在 acting 态）。
        if (agentDriven && name.equals("acting")) return new int[] { 0, 0, 1, 1 };
        // · 思考态 thinking（Claude 在想/读屏、没动手）→ 触层留【挖孔热区】，让用户能【双击挖孔打断 / 连点5卸载】。
        //   thinking 态不注入手势、不挡 Claude；pad=40dp 留足挖孔周边的双击热区。
        if (agentDriven && name.equals("thinking")) {
            int hz = (int) Math.ceil(cutoutD + d(40));
            // top 不上移（保持挖孔顶）：上移会把触层推进全屏 app 的系统「下拉状态栏」手势区，反被系统抢走下拉。
            return new int[] { Math.round(clamp(cutoutCx - hz / 2f, 0, Math.max(0, screenW() - hz))), Math.round(cutoutTop), hz, hz };
        }
        float D = cutoutD, capH = D * capHeightMul, capW = D * capLenMul;
        // 输入态=全屏宽顶部面板，触区即整条（含挖孔下方输入框；状态栏那段被系统占着、下面可点）。
        if (name.equals("input")) return new int[] { 0, 0, (int) Math.ceil(screenW()), (int) Math.ceil(inputBottomY()) };
        if (name.equals("confirm")) { ConfirmCard cc = confirmCard(); return regionInt(cc.left, cc.top, cc.w, cc.h); }
        float w, h, top;
        if (name.equals("answering")) {
            w = Math.min(screenW() - d(24), d(320));
            h = Math.max(capH, D + d(18) + answerLines().size() * d(21) + d(16)); top = cutoutTop;
        } else if (tightHotzone) {
            // 触发区做成【胶囊大小】：横向 = 胶囊宽(capW)，从整个胶囊都能下拉/点击，不再只挖孔中心一点；
            // 纵向 = 胶囊高 + 一点下拉余量(d28)，保证从胶囊任意位置起拖都够 MOVE 实时触发阈值、不至于没拉到阈值就拉出触层被 CANCEL。
            w = capW + d(8); h = capH + d(28); top = cutoutTop;
        } else {
            // 普通 overlay 回退：状态栏区域触摸被系统截走，从挖孔向下延伸越过状态栏保证「挖孔正下方」可点；
            // 触层带 FLAG_LAYOUT_IN_SCREEN 后即屏幕绝对坐标、对齐可见胶囊。
            w = Math.max(capW + d(18), D + d(44)); top = cutoutTop; h = D + d(48);
        }
        return regionInt(cutoutCx - w / 2, top, w, h);
    }
    private int[] regionInt(float left, float top, float w, float h) {
        int iw = (int) Math.ceil(w), ih = (int) Math.ceil(h);
        int x = Math.round(clamp(left, 0, Math.max(0, screenW() - iw)));
        return new int[] { x, Math.round(top), iw, ih };
    }
    private void emitTouchRegion() {
        if (touchListener == null || !cutoutSet) return;
        int[] r = touchRegion(sName);
        touchListener.onTouchRegion(r[0], r[1], r[2], r[3]);
    }

    // ============================ 状态切换 ============================
    public void setState(String name) {
        double t = now();
        sFrom = sName; sFromT0 = sT0; sFromRect = curRect == null ? null : curRect.clone();
        sName = name; sT0 = t;
        emitTouchRegion();   // 触层随状态变大小（隐形 → 无视觉抖动）
        kick();
    }
    private void kick() { postInvalidateOnAnimation(); }

    // —— E2：被 PhoneControlService（协调器）驱动 ——
    // 把真实操控活动映射成 HUD 态：screen→thinking、点按/输入等→acting、空闲→dormant。
    // 同态重复调用【不重启动画】（连续点按时心跳/思考保持连续、不抽搐）。dormant 清掉 agentDriven 让待机手势复活。
    public void setAgentState(String name) {
        boolean dormant = name.equals("dormant");
        agentDriven = !dormant;
        if (dormant) confirmCb = null;
        if (sName.equals(name)) { emitTouchRegion(); return; }   // 已在该态 → 维持动画，仅刷新触层尺寸
        setState(name);
    }
    // 高危确认（§13.2⑥）：胶囊从【行动态】演化成 ✕/√ 卡片、停住等用户点；点完 fireConfirm 回调并回行动/待机。
    public void showConfirm(String text, ConfirmCb cb) {
        if (text != null && !text.isEmpty()) TEXT_CONFIRM = text;
        confirmCb = cb; agentDriven = true;
        double t = now();
        sFrom = "acting"; sFromT0 = t - popDur - 0.1;
        sFromRect = shapeOf("acting", new float[6]);   // 状态切换时留一份稳定快照；不在逐帧热路径分配
        sName = "confirm"; sT0 = t;
        seqToken++;
        emitTouchRegion(); kick();
    }
    // 外部撤下确认卡片（用户未在超时内作答）：静默回待机，不触发回调。
    public void dismissConfirm() { confirmCb = null; setAgentState("dormant"); }
    private void fireConfirm(boolean ok) {
        ConfirmCb cb = confirmCb; confirmCb = null;   // 单次触发：置空防重复回调
        if (cb != null) cb.onResult(ok);
    }
    // 传输层报来的 Claude 回复 → 回复态显示（流式：未完成持续更新文本/重绘；done=最终）。
    public void showReply(String text, boolean done) {
        if (text != null && !text.isEmpty()) TEXT_ANSWER = text;
        agentDriven = true;
        if (!sName.equals("answering")) setState("answering");   // 思考/行动 → 回复态（药丸形变）
        else { emitTouchRegion(); kick(); }                       // 已在回复态：流式更新文本，重绘 + 触层随高度变
    }

    private float currentDragDy(double t) {
        if (dragSnapping) {
            float k = clamp((float) (t - dragSnapT0) / 0.3f, 0, 1);
            if (k >= 1) { dragSnapping = false; dragDy = 0; return 0; }
            return dragSnapFrom * (1 - easeOut(k));
        }
        return dragDy;
    }

    // ============================ 手势（由 service 隐形触层窗转发；坐标=触层局部 + winX/winY → 屏幕）============================
    // 挂载后手势（§2.5）：下拉橡皮泥→呼输入；双击→打断；连点5→卸载；回复态上拉退出/点续聊；confirm 点 ✕/√。空壳态不响应。
    private float downX, downY; private double downT; private boolean moved;

    public boolean handleTouch(MotionEvent e, int winX, int winY) {
        double t = now();
        float sx = e.getX() + winX, sy = e.getY() + winY;   // → 屏幕坐标
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                downX = sx; downY = sy; downT = t; moved = false;
                return true;   // 长按 Demo 全流程已移除（挂载方案不需要，且会干扰连点5判定）
            case MotionEvent.ACTION_MOVE:
                if (Math.hypot(sx - downX, sy - downY) > d(8)) moved = true;
                // 下拉橡皮泥：仅【挂载待命态】(armed dormant) 才响应——空壳不下拉。
                if (armed && sName.equals("dormant") && (sy - downY) > d(5)) {
                    dragActive = true; dragSnapping = false;
                    dragRaw = Math.max(0, sy - downY);
                    dragDy = puttyDy(dragRaw);
                    // 【实时触发】手指一旦下拉达阈值就立刻切输入栏、不等抬手：app 内手指拉出挖孔小触层会被系统 CANCEL，
                    // 等 UP 就晚了（CANCEL 先到→回弹、永远进不去=「未挂载形变回弹」真因）。阈值(pullTrigger)设得比
                    // 「拉出小触层的距离」小，保证在手指离开触层、被 CANCEL 之前就已切到输入栏。不加大触层=不遮挡 app。
                    if (dragRaw > gCapH * pullTrigger) {
                        dragActive = false; dragDy = 0; dragRaw = 0; dragSnapping = false;
                        setState("input");
                        if (summonListener != null) summonListener.onSummon();
                        return true;
                    }
                    kick();
                }
                return true;
            case MotionEvent.ACTION_CANCEL:
                // 系统取消手势：绝不当点击/卸载。但若【已拉够】，即便被异常 CANCEL 也照样切输入栏(别丢弃已完成的下拉)；没拉够才回弹。
                if (dragActive) {
                    dragActive = false;
                    if (dragRaw > gCapH * pullTrigger) {
                        dragDy = 0; dragRaw = 0; dragSnapping = false; setState("input");
                        if (summonListener != null) summonListener.onSummon();
                    } else { dragSnapFrom = dragDy; dragSnapping = true; dragSnapT0 = now(); kick(); }
                }
                return true;
            case MotionEvent.ACTION_UP:
                if (dragActive) {
                    dragActive = false;
                    if (dragRaw > gCapH * pullTrigger) {
                        // 下拉拉够 → 胶囊【跟手形变为输入框】(§13.2②) → 拉起原生输入条发指令。
                        dragDy = 0; dragRaw = 0; dragSnapping = false; setState("input");
                        if (summonListener != null) summonListener.onSummon();
                    } else { dragSnapFrom = dragDy; dragSnapping = true; dragSnapT0 = now(); kick(); }   // 没拉够 → 回弹
                } else if (!moved) {
                    if (!armed) {
                        // 空壳：不响应任何点击（挂载只能从 bridge 内拖菊花）。
                    } else if (sName.equals("dormant")
                            || (agentDriven && (sName.equals("thinking") || sName.equals("acting")))) {
                        // 挂载待命 / 操控中：连点判定 → 双击=打断、连点5=卸载（§2.5）。
                        // 仅【快速单击】(≤0.45s) 才计入连点——慢手势 / 下拉残尾绝不被误判成 tap 累加触发卸载。
                        if (t - downT <= 0.45) registerTap();
                    } else if (sName.equals("answering")) {
                        // 点回复态 → 回输入态继续对话（清 agentDriven，否则下拉/双击再入被拦）。
                        agentDriven = false; setState("input"); if (summonListener != null) summonListener.onSummon();
                    } else {
                        onTap(sx, sy);   // 确认态 ✕/√ 等
                    }
                } else if ((downY - sy) > d(40) && sName.equals("answering")) {
                    agentDriven = false; setState("dormant");   // 只有【回复态上拉】才回初始胶囊
                }
                return true;
        }
        return true;
    }
    // 连点判定：每次有效 tap 累加，延迟 TAP_WINDOW 后按累计次数分流——2=打断当前进程、5=卸载回空壳。
    // 延迟判定让「双击」不会在去往「连点5」途中被提前触发。
    private void registerTap() {
        tapBurst++;
        if (tapJudge != null) handler.removeCallbacks(tapJudge);
        tapJudge = () -> {
            int n = tapBurst; tapBurst = 0; tapJudge = null;
            if (n >= 5) { if (unmountListener != null) unmountListener.onUnmount(); }
            else if (n == 2) { if (interruptListener != null) interruptListener.onInterrupt(); }
            // 1/3/4 次：忽略
        };
        handler.postDelayed(tapJudge, TAP_WINDOW_MS);
    }

    private void onTap(float px, float py) {
        if (sName.equals("confirm")) {
            float u = easeInOut(clamp((float) (now() - sT0) / morphDur, 0, 1));
            if (u > 0.5f) {   // 背景图案把整卡分两半：点左半=拒绝(✕)、右半=同意(√)。
                if (px < cutoutCx) { fireConfirm(false); agentDriven = false; setState("dormant"); }   // 左 → 拒绝：回调 false、回待机
                else { fireConfirm(true); setState("acting"); }                                          // 右 → 同意：回调 true、续行动 HUD
            }
            return;
        }
        seqToken++;
        if (sName.equals("dormant")) { setState("input"); return; }
        int i = indexOf(sName);
        setState(ORDER[(i + 1) % ORDER.length]);
    }
    private int indexOf(String s) { for (int i = 0; i < ORDER.length; i++) if (ORDER[i].equals(s)) return i; return 0; }
}
