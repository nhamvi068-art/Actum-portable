# 批量画布的前端实现

这一目录是**批量画布**（「批量生图画布」那层前端）的实现。

## 它是怎么跑起来的

实现分成了**九个分段**：

| 分段 | 负责什么 |
|---|---|
| `state.js` | 画布的状态（`State`）、卡片索引、参考图池的便捷访问、模型选项、参数落库 |
| `api.js` | 和后端说话：加载画布、加载 / 落库参考图池、建画布 |
| `history.js` | 历史画布弹窗：列表、筛选、重命名、删除、切换画布、悬停大图预览 |
| `render.js` | 区域级渲染（`renderRegions`）、rAF 合并重绘、工具栏、提示词面板、参数条、参考图池 |
| `card-render.js` | 卡片网格：keyed 复用（`renderCardsKeyed`）、筛选 / 排序 / 搜索、单卡 HTML、进度卡、历史按钮 |
| `lazy.js` | `IntersectionObserver` 图片懒加载 |
| `bindings.js` | 事件绑定：卡片动作（事件委托）、提示词面板、区域级绑定 |
| `pickers.js` | 挑图、本地上传、卡片自己的参考图绑定、悬浮大图预览 |
| `cards.js` | 卡片编排：排序 / 复制 / 多选 / 批量操作、删除的后悔药、生成、进度同步 |

入口是上一层的 `batch-canvas.js`。它**不实现任何东西** —— 它只做一件事：

1. 收集所有分段（每个分段脚本把自己的**函数体**推进
   `window.MagpieBatchCanvasParts`）；
2. 把这些函数体**拼成一个函数体**，用 `new Function` 执行一次。

## 为什么是「拼源码」而不是「各自导出、互相 import」

拆出来的原因很直接：这个文件一度长到 7800 行 —— 改一处要读半屏代码才知道
会不会碰坏别处。

拆分的**难点**在于跨段调用有 461 处（`render()` 在渲染段里定义、
`cards.js` 里要用；`toast()`、`api()`、`findCard()` 几乎每段都要用）。

如果用「各自导出、互相 import」，每一处调用都要改成 `renderers.render()` 这样的
形式 —— 461 处机械改动，每一处都是潜在的回归点，而且以后每次改签名要改两处。

拼源码让拆分**纯粹是物理上的**：顶层 `const` / `function` 在所有分段之间
**互相可见**，和拆分之前完全一样。语义一个字节都没变。

## 加一个新分段

1. 在这个目录下建一个 `.js`，照这个形状写：

   ```javascript
   window.MagpieBatchCanvasParts = window.MagpieBatchCanvasParts || [];

   window.MagpieBatchCanvasParts.push(
       function (window) {
       // …这一段的代码…
       });
   ```

2. 在 `magpie/templates/gallery.html` 里加一个 `<script>` —— **排在
   `batch-canvas.js` 之前**（入口做拼接，分段得先登记）。

   分段之间的顺序不重要（它们只登记源码，不执行），但按依赖排更清楚。

3. 如果新分段的文件名不在 `magpie/static/batch-canvas/` 目录里，记得给
   `pyproject.toml` 的 `package-data` 加一条规则 —— 否则装完之后这个分段
   不会进 wheel，画布在用户机器上起不来。

## 踩过的坑

- **分段之间的加载顺序不重要** —— 但**入口必须在最后**。入口执行的时候，
  分段还没登记的话只能拼出一半的代码。
- **每一段的最后一行不能是 `//` 注释** —— 拼接时下一段会被注释掉。
  现在的分段末尾都是代码。
- **`package-data` 的 `static/*.js` 只匹配顶层** —— 子目录要单独写一条。
