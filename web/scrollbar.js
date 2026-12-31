// 自绘滚动条
// 原生滚动条的滑块高度完全由内容比例决定，且 ::-webkit-scrollbar-thumb 不支持
// min-height：提示词上千条时滑块只剩几像素，几乎抓不住。这里在列表右侧叠加
// 一层自绘滚动条，滑块尺寸与位置全部由脚本计算，保证永远可拖。

const HIDDEN_CLASS = "pb-scrollbar-hidden";
// 滑块最小高度：35px 随字号缩放，保证上千条数据时依然抓得住，
// 同时不会像按轨道比例兜底那样被撑得过高
const MIN_THUMB_BASE = 35;

export function createScrollbar({ root, list, scrollbar, thumb, onUserInput }) {
  let thumbHeight = 0;
  let dragging = false;
  let dragStartY = 0;
  let dragStartScroll = 0;
  let pendingY = 0;
  let syncFrame = 0;
  let moveFrame = 0;
  // 上次写入的像素值：值没变就不写样式，滚动时避免每帧触发无意义的样式重算
  let lastHeight = -1;
  let lastTop = -1;

  // 滚动条宽度与滑块最小高度都跟随设置里的字号比例，读失败按 1 处理。
  // 这个比例只在设置变化时改动，缓存下来避免滚动时每帧 getComputedStyle
  let scaleCache = 0;
  function fontScale() {
    if (scaleCache) return scaleCache;
    const raw = getComputedStyle(root).getPropertyValue("--pb-font-scale");
    const value = parseFloat(raw);
    scaleCache = Number.isFinite(value) && value > 0 ? value : 1;
    return scaleCache;
  }

  // 字号设置变更后必须让缓存失效，否则滑块宽度/最小高度会一直用旧比例
  function invalidate() {
    scaleCache = 0;
  }

  function setHidden(hidden) {
    if (scrollbar.classList.contains(HIDDEN_CLASS) === hidden) return;
    scrollbar.classList.toggle(HIDDEN_CLASS, hidden);
  }

  function sync() {
    const clientH = list.clientHeight;
    const scrollH = list.scrollHeight;
    // 列表不可见（切到其它工作流标签）时几何全是 0，先隐藏，
    // 等可见后由 ResizeObserver / 滚动位置恢复流程再同步
    if (!clientH || !scrollH) {
      setHidden(true);
      return;
    }
    // 内容不溢出：不需要滚动条（+1 容错像素级舍入）
    if (scrollH <= clientH + 1) {
      setHidden(true);
      return;
    }

    // 轨道与列表同高；隐藏状态下量不到自身高度，用列表高度兜底
    const trackH = scrollbar.clientHeight || clientH;
    const scale = fontScale();
    const minThumb = MIN_THUMB_BASE * scale;
    // 先按内容比例算滑块高度，再夹在 [最小可抓取高度, 轨道高度] 之间
    const height = Math.round(
      Math.min(trackH, Math.max(minThumb, (trackH * clientH) / scrollH))
    );
    const maxScroll = scrollH - clientH;
    const maxTop = Math.max(0, trackH - height);
    // 滚动进度映射到轨道剩余可移动距离（不是轨道总高），到底时滑块正好贴底
    const top = maxScroll > 0 ? (list.scrollTop / maxScroll) * maxTop : 0;

    thumbHeight = height;
    setHidden(false);
    if (height !== lastHeight) {
      lastHeight = height;
      thumb.style.height = `${height}px`;
    }
    const roundedTop = Math.round(Math.min(maxTop, Math.max(0, top)));
    if (roundedTop !== lastTop) {
      lastTop = roundedTop;
      thumb.style.top = `${roundedTop}px`;
    }
  }

  // 滚动 / resize 可能一帧内触发多次，按帧合并
  function scheduleSync() {
    if (syncFrame) return;
    syncFrame = requestAnimationFrame(() => {
      syncFrame = 0;
      sync();
    });
  }

  // 像素位移换算成内容位移：拖完轨道剩余可移动距离 = 滚完整个可滚动范围
  function applyDrag() {
    moveFrame = 0;
    if (!dragging) return;
    const trackH = scrollbar.clientHeight || list.clientHeight;
    const space = trackH - thumbHeight;
    const range = list.scrollHeight - list.clientHeight;
    // 轨道比滑块还短（内容刚好溢出）或没有可滚动距离时无需换算
    if (space <= 0 || range <= 0) return;
    list.scrollTop = dragStartScroll + ((pendingY - dragStartY) * range) / space;
  }

  function onPointerDown(event) {
    if (event.button) return; // 只响应左键
    // 轨道空白不响应点击（光标也是默认箭头），只有滑块可拖动
    if (event.target !== thumb) return;
    event.preventDefault();
    event.stopPropagation();
    // 拖动滑块会直接改写 scrollTop，先标记为用户主动输入，
    // 否则滚动位置记忆会把"拖到顶部"误判成浏览器把位置清零而回滚
    onUserInput?.();
    dragging = true;
    dragStartY = event.clientY;
    dragStartScroll = list.scrollTop;
    // 指针捕获：拖出滑块甚至列表区域也能继续跟手，松手前不丢事件
    scrollbar.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event) {
    if (!dragging) return;
    pendingY = event.clientY;
    // 拖动过程中持续刷新"用户主动输入"的时间戳：
    // 从深处一路拖到顶部可能超过防误判的时间窗，不刷新会被当成浏览器把位置清零
    onUserInput?.();
    if (moveFrame) return;
    moveFrame = requestAnimationFrame(applyDrag);
  }

  function endDrag(event) {
    if (!dragging) return;
    // 收尾：把最后一帧还没落地的位移补上，避免松手位置差一点
    if (moveFrame) {
      cancelAnimationFrame(moveFrame);
      moveFrame = 0;
      applyDrag();
    }
    dragging = false;
    if (event && scrollbar.hasPointerCapture?.(event.pointerId)) {
      scrollbar.releasePointerCapture(event.pointerId);
    }
  }

  // 轨道上的滚轮不在这里处理：节点的 window 捕获阶段监听会先
  // stopPropagation，这里的 wheel 监听永远不会被调用，转发逻辑统一放在 prompt_box.js
  list.addEventListener("scroll", scheduleSync, { passive: true });
  scrollbar.addEventListener("pointerdown", onPointerDown);
  scrollbar.addEventListener("pointermove", onPointerMove);
  scrollbar.addEventListener("pointerup", endDrag);
  scrollbar.addEventListener("pointercancel", endDrag);
  scrollbar.addEventListener("lostpointercapture", endDrag);
  // 拖节点高度、字号切换都会改变视口高度，轨道高度与滑块尺寸要跟着重算
  const observer =
    typeof ResizeObserver === "function" ? new ResizeObserver(scheduleSync) : null;
  observer?.observe(list);

  sync();

  function destroy() {
    list.removeEventListener("scroll", scheduleSync);
    scrollbar.removeEventListener("pointerdown", onPointerDown);
    scrollbar.removeEventListener("pointermove", onPointerMove);
    scrollbar.removeEventListener("pointerup", endDrag);
    scrollbar.removeEventListener("pointercancel", endDrag);
    scrollbar.removeEventListener("lostpointercapture", endDrag);
    observer?.disconnect();
    if (syncFrame) {
      cancelAnimationFrame(syncFrame);
      syncFrame = 0;
    }
    if (moveFrame) {
      cancelAnimationFrame(moveFrame);
      moveFrame = 0;
    }
    dragging = false;
  }

  return { sync, invalidate, destroy };
}
