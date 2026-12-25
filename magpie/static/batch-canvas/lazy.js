/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 图片懒加载

``IntersectionObserver`` 驱动的图片懒加载。

屏外的缩略图**先不请求** —— 滚进视口了才设 ``src``。

   这一段是**分段脚本** —— 它不是一个自足的模块，而是一段会被
   拼进同一个闭包执行的代码。拼接之后，顶层的 ``const`` /
   ``function`` 在所有分段之间**互相可见**（和拆分之前一样）。

   怎么加新的一段：在 ``magpie/static/batch-canvas/`` 下建一个
   ``.js`` 文件，照这个形状写，然后在 ``gallery.html`` 里加一个
   ``<script>`` —— 顺序按依赖排（底层在前）。
   ═══════════════════════════════════════════════════════════════════ */

// 分段登记表 —— 第一个加载的分段把它建出来。
window.MagpieBatchCanvasParts = window.MagpieBatchCanvasParts || [];

window.MagpieBatchCanvasParts.push(
    function (window) {

    /* ── 图片懒加载 ─────────────────────────────── */
    /**
     * 图片懒加载的观察器 —— **一个**就够，全画布共用。
     *
     * 为什么不用 ``loading="lazy"`` 就完事：那个属性是浏览器
     * **自己**判断的，判定时机和阈值不可控，而且对「已经在 DOM
     * 里但滚出视口很远」的图不友好。用 ``IntersectionObserver``
     * 可以**明确**地控制「什么时候请求这张图」。
     *
     * 一张画布几百张卡，每张卡好几张缩略图 —— 首屏之外的图
     * **先不请求**，滚到了再请求。
     */
    let imageObserver = null;

    /** 观察器不可用时的兜底标记 —— 已经退化成「全都直接加载」。 */
    let imageObserverBroken = false;

    /**
     * 懒加载的**预加载边距** —— 视口外这么多像素内的图也提前加载。
     *
     * 为什么不是 0：用户滚动的速度比加载快。如果只在「完全可见」
     * 时才请求，图片会**加载不及** —— 用户看到的是一片空白，
     * 然后图突然冒出来。提前 400px 请求，滚动起来就是连续的。
     */
    const LAZY_MARGIN = '400px';

    /**
     * 把一张「还没设 ``src``」的图片挂上观察器。
     *
     * 观察器不可用（老浏览器、测试环境）时**立刻**补上 ``src`` ——
     * 宁可没有懒加载，也不能让图**永远不出现**。
     */
    function observeLazyImage(img) {
        if (!img) return;
        if (imageObserverBroken || !imageObserver) {
            loadLazyImage(img);
            return;
        }
        try {
            imageObserver.observe(img);
        } catch (err) {
            imageObserverBroken = true;
            loadLazyImage(img);
        }
    }
    function loadLazyImage(img) {
        if (!img) return;
        const src = img.getAttribute('data-src');
        if (!src) return;
        img.setAttribute('src', src);
        img.removeAttribute('data-src');
    }
    /**
     * 拿到（或建）图片观察器。
     *
     * 只建**一个** —— 观察器本身有成本，几百张卡各建一个观察器
     * 比不用懒加载还慢。
     */
    function getImageObserver() {
        if (imageObserver || imageObserverBroken) return imageObserver;
        const IO = typeof window !== 'undefined'
            ? window.IntersectionObserver : null;
        if (!IO) {
            imageObserverBroken = true;
            return null;
        }
        try {
            imageObserver = new IO(function (entries) {
                entries.forEach((entry) => {
                    if (!entry.isIntersecting) return;
                    loadLazyImage(entry.target);
                    if (imageObserver) imageObserver.unobserve(entry.target);
                });
            }, { rootMargin: LAZY_MARGIN });
        } catch (err) {
            imageObserverBroken = true;
            imageObserver = null;
        }
        return imageObserver;
    }
    /**
     * 给一个容器里所有「待加载」的图片挂上观察器。
     *
     * 每次重画卡片网格之后都要调一次 —— 新卡片里有新的图。
     */
    function observeLazyImagesIn(root) {
        if (!root || !root.querySelectorAll) return;
        const imgs = root.querySelectorAll('img[data-src]');
        if (!imgs.length) return;
        if (!getImageObserver()) {
            // 没有观察器 —— 全部直接加载。
            Array.prototype.forEach.call(imgs, loadLazyImage);
            return;
        }
        Array.prototype.forEach.call(imgs, observeLazyImage);
    }

    });
