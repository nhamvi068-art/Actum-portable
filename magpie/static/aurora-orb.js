/* 幻彩极光琉璃光球 —— canvas 实现的「AI 引擎就绪」指示器。
 *
 * 原来图库助手欢迎页的光球是纯 CSS 的多层渐变（.chat-orb__plasma 等），
 * 静态、层次有限。这份实现把它换成真正在跑的 canvas 场景：
 * 极光珠光底色 → 深海蓝紫智核 → 5 层流体能量团 → 思考态流光丝带 →
 * 景深星尘光斑 → 顶部高光 + 菲涅尔琉璃边缘。
 *
 * 坐标系：参考画布是 300×300，所有尺寸常量都按 300 基准写，绘制时
 * 乘以 K = width / 300。所以光球放到 50px 还是 300px 大小时观感一致。
 *
 * 用法：
 *   const orb = MagpieAuroraOrb.mount(canvasEl);
 *   orb.setResonant(true);   // 悬停引导项时「共鸣」增亮
 *   orb.setPointer(x, y);    // 手动指定指针位置（-1 ~ 1），一般不用
 *   orb.pulse();             // 手动触发一次能量脉冲
 *   orb.destroy();           // 组件卸载时务必调用
 *
 * 鼠标跟随：
 * - 引擎自己监听指针，把位置归一化到 -1 ~ 1，再做惯性插值。
 * - 指针靠近时光球进入「专注态」：转速提高、亮度增强；远离则回落。
 * - 内部的智核、流体团、星尘、高光都会朝指针偏移 —— 越靠近的层位移
 *   越大，形成有景深的视差，而不是整张画布平移。
 * - 点击画布会打出一圈能量脉冲（pulse），随后自然衰减。
 *
 * 性能注意：
 * - 只有一个 72px 左右的小画布，绘制成本可忽略。
 * - 页面隐藏或画布脱离文档时暂停 rAF，避免后台空转。
 * - dpr 上限 2.5，高分屏上不至于拖慢合成。
 */
(function () {
    'use strict';

    // 幻彩极光 (Aurora) 色板
    const PALETTE = {
        baseTop: '#ffffff',
        baseMid: '#c4b5fd',
        baseBottom: '#38bdf8',
        deepCore: '#4f46e5',
        blobs: [
            { color: 'rgba(6, 182, 212, 0.85)', radius: 0.65, speed: 1.2, phase: 0.0 },
            { color: 'rgba(168, 85, 247, 0.78)', radius: 0.58, speed: -1.0, phase: 1.8 },
            { color: 'rgba(236, 72, 153, 0.65)', radius: 0.50, speed: 1.5, phase: 3.6 },
            { color: 'rgba(255, 255, 255, 0.90)', radius: 0.44, speed: -1.1, phase: 0.9 },
            { color: 'rgba(59, 130, 246, 0.75)', radius: 0.56, speed: 0.9, phase: 4.8 }
        ]
    };

    /* The toolbar variant — a netter (more saturated) palette tuned for a
       28px icon where the big one reads as a soft glow. */
    const MINI_PALETTE = {
        baseTop: '#ffffff',
        baseMid: '#c4b5fd',
        baseBottom: '#38bdf8',
        deepCore: '#4f46e5',
        blobs: [
            { color: 'rgba(6, 182, 212, 0.88)', radius: 0.68, speed: 1.2, phase: 0.0 },
            { color: 'rgba(168, 85, 247, 0.82)', radius: 0.60, speed: -1.0, phase: 1.8 },
            { color: 'rgba(236, 72, 153, 0.72)', radius: 0.52, speed: 1.5, phase: 3.6 },
            { color: 'rgba(255, 255, 255, 0.94)', radius: 0.46, speed: -1.1, phase: 0.9 },
            { color: 'rgba(59, 130, 246, 0.80)', radius: 0.58, speed: 0.9, phase: 4.8 }
        ]
    };

    const REF = 300;   // 参考画布边长（基准单位）

    // 14 颗内部悬浮景深星尘光斑
    function makeBokeh(count) {
        return Array.from({ length: count }, (_, i) => ({
            angle: (i / count) * Math.PI * 2,
            dist: 0.18 + Math.random() * 0.58,
            size: 1.8 + Math.random() * 4.2,
            speed: 0.25 + Math.random() * 0.55,
            phase: Math.random() * Math.PI * 2,
            isHero: i < 3
        }));
    }

    /* The morphing outline of the sphere.
     *
     * The radius wobbles with three out-of-phase sine waves so the
     * silhouette never repeats visibly, but the amplitude stays tiny
     * (``morph``) — a crystal rim, not a blob. ``steps`` is high enough
     * that the 72-segment polygon reads as smooth at 100px.
     */
    function orbRadius(theta, time, morph) {
        const n = Math.sin(theta * 3 + time * 2.2) * 0.45
            + Math.cos(theta * 4 - time * 1.7) * 0.35
            + Math.sin(theta * 5 + time * 3.1) * 0.20;
        return 1 + n * morph;
    }

    function traceOrbPathOn(ctx, cx, cy, baseR, time, morph) {
        const steps = 72;
        ctx.beginPath();
        for (let i = 0; i <= steps; i++) {
            const theta = (i / steps) * Math.PI * 2;
            const r = baseR * orbRadius(theta, time, morph);
            const x = cx + Math.cos(theta) * r;
            const y = cy + Math.sin(theta) * r;
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.closePath();
    }

    function mount(canvas, options) {
        if (!canvas || !canvas.getContext) return null;
        const opts = options || {};
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        const fallbackSize = opts.size || 96;
        const palette = opts.palette || PALETTE;
        const bokehList = opts.bokeh || makeBokeh(opts.bokehCount || 14);
        // 球体半径 = 画布短边 × orbScale（默认 0.36，与参考稿一致）。
        const orbScale = opts.orbScale || 0.36;
        // 轮廓抖动幅度：小图标要更「实心」，抖动大了边缘就散了。
        const morph = opts.morph !== undefined ? opts.morph : 0.042 * 0.35;
        // 时间流速：悬停时加速，靠 setSpeed() 平滑过渡。
        const baseSpeed = opts.speed || 2.6;
        let speedMult = baseSpeed;
        let speedTarget = baseSpeed;
        // 呼吸/漂移幅度，按画布尺寸缩放。
        const drift = opts.drift !== undefined ? opts.drift : 5;
        const breathe = opts.breathe !== undefined ? opts.breathe : 0.025;
        const swell = opts.swell !== undefined ? opts.swell : 0.3 * 0.04;
        // 智核强度。
        const coreAlpha = opts.coreAlpha !== undefined ? opts.coreAlpha : 0.38;
        // 是否有「思考态流光丝带」——28px 的小图标上那两条波纹只会糊成一团。
        const ribbons = opts.ribbons !== false;
        // 边缘微边线的颜色与透明度。
        const rimColor = opts.rimColor || 'rgba(139, 92, 246, 0.18)';
        const rimBoost = opts.rimBoost !== undefined ? opts.rimBoost : 0.22;
        // dpr 上限。
        const maxDpr = opts.maxDpr || 2.5;

        /* ── 指针跟随 ──────────────────────────────────────────────────
         *
         * follow      : 是否让光球跟随指针（默认关，避免破坏既有调用方）。
         * followSpread: 指针归一化的跨度倍数。1 = 光球只在自身范围内响应；
         *               越大则页面里远处移动指针也能让光球「转头」。
         * focusRadius : 指针进入这个半径（画布短边的倍数）时进入「专注态」。
         * parallax    : 视差总强度。内部的智核/流体团/星尘按各自深度位移。
         */
        const follow = opts.follow === true;
        const followSpread = opts.followSpread !== undefined ? opts.followSpread : 2.6;
        const focusRadius = opts.focusRadius !== undefined ? opts.focusRadius : 0.9;
        const parallax = opts.parallax !== undefined ? opts.parallax : 1;

        let width = fallbackSize;
        let height = fallbackSize;
        let K = fallbackSize / REF;
        let t = 0;
        let raf = null;
        let alive = false;
        let destroyed = false;
        let resonant = 0;      // 0 = 常态，1 = 共鸣（悬停引导项）
        let resonantTarget = 0;

        /* 指针状态：target 是原始值，smooth 是惯性插值后的值。 */
        const pointer = { x: 0, y: 0 };
        const pointerTarget = { x: 0, y: 0 };
        let focus = 0;          // 0 ~ 1，专注态强度
        let focusTarget = 0;
        let pulseEnergy = 0;    // 点击脉冲，0 ~ 1

        function clamp(n, lo, hi) {
            return n < lo ? lo : (n > hi ? hi : n);
        }

        /* 把一次指针事件换算成 -1 ~ 1 的球内坐标。 */
        function onPointerMove(event) {
            const rect = canvas.getBoundingClientRect();
            if (!rect || !rect.width) return;
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const spanX = (rect.width / 2) * followSpread;
            const spanY = (rect.height / 2) * followSpread;
            pointerTarget.x = clamp((event.clientX - cx) / (spanX || 1), -1, 1);
            pointerTarget.y = clamp((event.clientY - cy) / (spanY || 1), -1, 1);

            /* 指针是否靠得够近 —— 近了就「专注」，转速与亮度一起上去。 */
            const dx = event.clientX - cx;
            const dy = event.clientY - cy;
            const near = Math.min(rect.width, rect.height) * focusRadius;
            focusTarget = (dx * dx + dy * dy) <= (near * near) ? 1 : 0;
        }

        function onPointerLeave() {
            pointerTarget.x = 0;
            pointerTarget.y = 0;
            focusTarget = 0;
        }

        function onClick() {
            pulseEnergy = 1;
        }

        if (follow) {
            window.addEventListener('mousemove', onPointerMove);
            window.addEventListener('mouseleave', onPointerLeave);
            if (canvas.addEventListener) {
                canvas.addEventListener('click', onClick);
            }
        }

        function resize() {
            const rect = canvas.getBoundingClientRect();
            width = rect.width || fallbackSize;
            height = rect.height || fallbackSize;
            const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
            canvas.width = Math.round(width * dpr);
            canvas.height = Math.round(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            K = Math.min(width, height) / REF;
        }

        function traceOrbPath(cx, cy, baseR, time, morph) {
            traceOrbPathOn(ctx, cx, cy, baseR, time, morph);
        }

        function render() {
            if (destroyed) return;
            // 深度思考：流体推演速率（悬停时由 setSpeed() 加速）
            speedMult += (speedTarget - speedMult) * 0.1;
            resonant += (resonantTarget - resonant) * 0.08;

            /* 指针惯性插值 —— 0.08 的系数让光球「跟得上但不粘手」。 */
            pointer.x += (pointerTarget.x - pointer.x) * 0.08;
            pointer.y += (pointerTarget.y - pointer.y) * 0.08;
            focus += (focusTarget - focus) * 0.06;
            pulseEnergy *= 0.93;

            /* 共鸣 + 专注 + 脉冲，三者叠加成最终亮度/速度增益。 */
            const boost = 1 + resonant * 0.35 + focus * 0.22 + pulseEnergy * 0.18;
            /* 专注与脉冲会让流体转得更快 —— 引擎「被唤醒」的体感。 */
            const speedBoost = 1 + focus * 0.45 + pulseEnergy * 0.3;
            t += 0.016 * speedMult * speedBoost;

            ctx.clearRect(0, 0, width, height);

            const baseR = Math.min(width, height) * orbScale
                * (1 + Math.sin(t * 1.6) * breathe + swell + pulseEnergy * 0.1);

            /* 球心随指针轻微平移 —— 整颗球「迎向」鼠标，但不动太多，
               否则会看出是画布在移动而不是球在转头。 */
            const cx = width / 2 + pointer.x * baseR * 0.16 * parallax;
            const cy = height / 2 + Math.sin(t * 1.3) * drift * K
                + pointer.y * baseR * 0.16 * parallax;

            ctx.save();
            traceOrbPath(cx, cy, baseR, t, morph);
            ctx.clip();

            // 1. 极光珠光底色
            const baseGrad = ctx.createLinearGradient(
                cx - baseR * 0.6, cy - baseR * 0.8,
                cx + baseR * 0.6, cy + baseR * 0.9
            );
            baseGrad.addColorStop(0, palette.baseTop);
            baseGrad.addColorStop(0.45, palette.baseMid);
            baseGrad.addColorStop(1, palette.baseBottom);
            ctx.fillStyle = baseGrad;
            ctx.fillRect(cx - baseR * 1.3, cy - baseR * 1.3, baseR * 2.6, baseR * 2.6);

            // 2. 深海宝石蓝紫智核 —— 跟随指针的偏移最大，是「视线」所在。
            const coreX = cx + Math.cos(t * 0.9) * baseR * 0.1
                + pointer.x * baseR * 0.22 * parallax;
            const coreY = cy + Math.sin(t * 1.1) * baseR * 0.1
                + pointer.y * baseR * 0.22 * parallax;
            const deepGrad = ctx.createRadialGradient(
                coreX, coreY, baseR * 0.05, coreX, coreY, baseR * 0.85
            );
            deepGrad.addColorStop(0, palette.deepCore);
            deepGrad.addColorStop(0.55, 'rgba(56, 189, 248, 0.25)');
            deepGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
            ctx.globalAlpha = coreAlpha * boost;
            ctx.fillStyle = deepGrad;
            ctx.fillRect(cx - baseR * 1.3, cy - baseR * 1.3, baseR * 2.6, baseR * 2.6);
            ctx.globalAlpha = 1;

            // 3. 5 层幻彩极光流体能量团
            palette.blobs.forEach((blob, idx) => {
                const angle = t * blob.speed + blob.phase;
                const orbitR = baseR * (0.36 + 0.12 * Math.sin(t * 0.7 + idx));
                /* 每个能量团有各自的景深系数，位移量递减 —— 形成视差层。 */
                const depth = 0.10 + idx * 0.018;
                const bx = cx + Math.cos(angle) * orbitR
                    + pointer.x * baseR * depth * parallax;
                const by = cy + Math.sin(angle * 1.3) * orbitR
                    + pointer.y * baseR * depth * parallax;
                const br = baseR * blob.radius
                    * (1 + 0.15 * Math.sin(t * 1.5 + idx) + focus * 0.08);

                const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
                g.addColorStop(0, blob.color);
                g.addColorStop(0.6, blob.color.replace(/[\d.]+\)$/g, '0.25)'));
                g.addColorStop(1, 'rgba(255, 255, 255, 0)');

                ctx.globalCompositeOperation = idx === 3 ? 'screen' : 'source-over';
                ctx.globalAlpha = boost;
                ctx.fillStyle = g;
                ctx.beginPath();
                ctx.arc(bx, by, br, 0, Math.PI * 2);
                ctx.fill();
            });
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = 'source-over';

            // 4. 思考态流光丝带波纹
            for (let w = 0; w < (ribbons ? 2 : 0); w++) {
                ctx.beginPath();
                for (let x = -baseR * 1.2; x <= baseR * 1.2; x += 6 * K) {
                    const waveY = Math.sin((x / baseR) * 2.5 + t * (1.8 + w * 0.5) + w)
                        * baseR * 0.265;
                    const py = cy + waveY + (w - 0.5) * baseR * 0.18;
                    if (x === -baseR * 1.2) ctx.moveTo(cx + x, py); else ctx.lineTo(cx + x, py);
                }
                ctx.strokeStyle = 'rgba(255, 255, 255, ' + (0.35 * boost).toFixed(3) + ')';
                ctx.lineWidth = baseR * 0.18;
                ctx.lineCap = 'round';
                ctx.filter = 'blur(' + (8 * K).toFixed(2) + 'px)';
                ctx.stroke();
                ctx.filter = 'none';
            }

            // 5. 悬浮星尘光斑 (Bokeh) —— 景深最浅，几乎不动，只做轻微视差。
            bokehList.forEach(p => {
                const a = p.angle + t * p.speed * 0.45;
                const d = baseR * p.dist * (0.85 + 0.15 * Math.sin(t + p.phase));
                /* z 越大越靠前，位移越大 —— 3D 景深的廉价近似。 */
                const z = (p.dist - 0.45) * 2;
                const px = cx + Math.cos(a) * d
                    + pointer.x * baseR * 0.09 * z * parallax;
                const py = cy + Math.sin(a * 0.85) * d
                    + pointer.y * baseR * 0.09 * z * parallax;
                const twinkle = 0.55 + 0.45 * Math.sin(t * 2.4 + p.phase);
                const r = (p.isHero ? p.size * 1.35 : p.size * 0.85) * 2.2 * K;

                const bg = ctx.createRadialGradient(px, py, 0, px, py, r);
                bg.addColorStop(0, 'rgba(255, 255, 255, ' + (0.95 * twinkle * boost).toFixed(3) + ')');
                bg.addColorStop(0.45, 'rgba(224, 242, 254, ' + (0.55 * twinkle * boost).toFixed(3) + ')');
                bg.addColorStop(1, 'rgba(255, 255, 255, 0)');
                ctx.fillStyle = bg;
                ctx.beginPath();
                ctx.arc(px, py, r, 0, Math.PI * 2);
                ctx.fill();
            });

            // 6. 顶部柔光高光 —— 跟着指针走，像光源被鼠标牵引。
            const specX = cx - baseR * 0.35 + pointer.x * baseR * 0.12 * parallax;
            const specY = cy - baseR * 0.38 + pointer.y * baseR * 0.12 * parallax;
            const specGrad = ctx.createRadialGradient(
                specX, specY, baseR * 0.02, specX, specY, baseR * 0.55
            );
            specGrad.addColorStop(0, 'rgba(255, 255, 255, ' + (0.90 * boost).toFixed(3) + ')');
            specGrad.addColorStop(0.45, 'rgba(255, 255, 255, ' + (0.32 * boost).toFixed(3) + ')');
            specGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
            ctx.fillStyle = specGrad;
            ctx.beginPath();
            ctx.arc(specX, specY, baseR * 0.55, 0, Math.PI * 2);
            ctx.fill();

            // 7. 360° 菲涅尔琉璃内折射边缘
            const fresnelGrad = ctx.createRadialGradient(
                cx, cy, baseR * 0.70, cx, cy, baseR * 1.01
            );
            fresnelGrad.addColorStop(0, 'rgba(255, 255, 255, 0)');
            fresnelGrad.addColorStop(0.75, 'rgba(255, 255, 255, 0.15)');
            fresnelGrad.addColorStop(0.92, 'rgba(255, 255, 255, ' + (0.68 * boost).toFixed(3) + ')');
            fresnelGrad.addColorStop(1, 'rgba(255, 255, 255, ' + (0.96 * boost).toFixed(3) + ')');
            ctx.fillStyle = fresnelGrad;
            ctx.fillRect(cx - baseR * 1.2, cy - baseR * 1.2, baseR * 2.4, baseR * 2.4);

            ctx.restore();

            // 8. 无外光净透琉璃微边线
            traceOrbPath(cx, cy, baseR, t, morph);
            ctx.strokeStyle = rimColor.replace(
                /([\d.]+)\)$/,
                (m, a) => (parseFloat(a) + resonant * rimBoost).toFixed(3) + ')'
            );
            ctx.lineWidth = Math.max(1, 1.2 * K);
            ctx.stroke();

            raf = requestAnimationFrame(render);
        }

        function start() {
            if (alive || destroyed) return;
            alive = true;
            raf = requestAnimationFrame(render);
        }

        function stop() {
            if (!alive) return;
            alive = false;
            if (raf) cancelAnimationFrame(raf);
            raf = null;
        }

        function onVisibility() {
            if (document.hidden) stop();
            else if (canvas.isConnected) start();
        }

        resize();
        start();

        window.addEventListener('resize', resize);
        document.addEventListener('visibilitychange', onVisibility);

        return {
            /** 共鸣态：悬停下面的引导项时光球增亮。 */
            setResonant(on) {
                resonantTarget = on ? 1 : 0;
            },
            /** 流转速率：悬停时加速极光。倍率是「倍速」不是绝对值。 */
            setSpeed(mult) {
                speedTarget = baseSpeed * (mult || 1);
            },
            /** 手动指定指针位置（-1 ~ 1）。不给参数则回到正中。 */
            setPointer(x, y) {
                pointerTarget.x = clamp(typeof x === 'number' ? x : 0, -1, 1);
                pointerTarget.y = clamp(typeof y === 'number' ? y : 0, -1, 1);
            },
            /** 手动进入/退出专注态（转速与亮度提升）。 */
            setFocus(on) {
                focusTarget = on ? 1 : 0;
            },
            /** 手动打一次能量脉冲。 */
            pulse() {
                pulseEnergy = 1;
            },
            resize,
            destroy() {
                destroyed = true;
                stop();
                window.removeEventListener('resize', resize);
                document.removeEventListener('visibilitychange', onVisibility);
                if (follow) {
                    window.removeEventListener('mousemove', onPointerMove);
                    window.removeEventListener('mouseleave', onPointerLeave);
                    if (canvas.removeEventListener) {
                        canvas.removeEventListener('click', onClick);
                    }
                }
            }
        };
    }

    window.MagpieAuroraOrb = {
        mount: mount,
        PALETTE: PALETTE,
        MINI_PALETTE: MINI_PALETTE,
        /* Internal helpers, exposed so the Node self-check can assert on
           them without a browser. Same pattern as blur-tool.js. */
        internals: {
            REF: REF,
            MORPH: 0.042 * 0.35,
            ORB_SCALE: 0.36,
            makeBokeh: makeBokeh,
            orbRadius: orbRadius,
            traceOrbPath: traceOrbPathOn,
        },
    };
})();
