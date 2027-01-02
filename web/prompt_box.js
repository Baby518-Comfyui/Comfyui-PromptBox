import { app } from "../../scripts/app.js";
import { api as comfyApi } from "../../scripts/api.js";
import {
  getCategories,
  getGroups,
  getPrompt,
  getTags,
  listPrompts,
  setPromptThumbnail,
  uploadImage,
} from "./api.js";
import { createEditor } from "./editor.js";
import { createRenderer } from "./render.js";
import { createScrollbar } from "./scrollbar.js";
import { PANEL_HTML, queryElements } from "./template.js";
import {
  DEFAULT_SORT,
  FONT_SIZE_KEY,
  LORA_POSITION_KEY,
  SORT_KEY,
  SORT_OPTIONS,
  THUMB_RATIO_KEY,
  AUTO_THUMB_KEY,
  ensureStyles,
  hideWidget,
  onStylesReady,
} from "./utils.js";

const NODE_TYPE = "PromptBox";

const LIST_OUTPUT_LABELS = ["正向提示词list", "负向提示词list"];
const BASE_OUTPUT_LABELS = ["正向提示词", "负向提示词"];

// 所有节点实例共享一个布局同步定时器：轮询全局只有一个，主题探测每轮也只做一次
const layoutSyncTasks = new Set();
let layoutSyncTimer = 0;

function registerLayoutSync(task) {
  layoutSyncTasks.add(task);
  if (!layoutSyncTimer) {
    layoutSyncTimer = window.setInterval(() => {
      const light = detectLightTheme();
      for (const task of layoutSyncTasks) task(light);
    }, 800);
  }
}

function unregisterLayoutSync(task) {
  layoutSyncTasks.delete(task);
  if (!layoutSyncTasks.size && layoutSyncTimer) {
    window.clearInterval(layoutSyncTimer);
    layoutSyncTimer = 0;
  }
}

function detectLightTheme() {
  const values = [];
  try {
    values.push(app.extensionManager?.setting?.get?.("Comfy.ColorPalette"));
  } catch {}
  try {
    values.push(app.ui?.settings?.getSettingValue?.("Comfy.ColorPalette"));
  } catch {}
  for (const value of values) {
    const text = String(value || "").toLowerCase();
    if (!text) continue;
    if (text.includes("light")) return true;
    if (text.includes("dark")) return false;
  }

  const style = getComputedStyle(document.documentElement);
  for (const name of ["--comfy-menu-bg", "--bg-color"]) {
    const raw = style.getPropertyValue(name).trim();
    const match = raw.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
    if (match) {
      const r = Number(match[1]);
      const g = Number(match[2]);
      const b = Number(match[3]);
      return (r * 299 + g * 587 + b * 114) / 1000 > 140;
    }
  }
  return false;
}

function setupNode(node) {
  ensureStyles();

  const textWidget = node.widgets?.find((w) => w.name === "prompt_text");
  const idWidget = node.widgets?.find((w) => w.name === "selected_id");
  const negativeTextWidget = node.widgets?.find((w) => w.name === "negative_text");
  const loraPositionWidget = node.widgets?.find((w) => w.name === "lora_position");
  const listOutputsWidget = node.widgets?.find(
    (w) => w.name === "show_list_outputs"
  );
  hideWidget(textWidget);
  hideWidget(idWidget);
  hideWidget(negativeTextWidget);
  hideWidget(loraPositionWidget);

  const savedSort = window.localStorage.getItem(SORT_KEY);
  const savedFontSize = window.localStorage.getItem(FONT_SIZE_KEY) || "default";
  const savedThumbRatio = window.localStorage.getItem(THUMB_RATIO_KEY) || "1:1";
  // 默认开启：未显式设置过（null）视为开
  const savedAutoThumb = window.localStorage.getItem(AUTO_THUMB_KEY);
  const savedLoraPosition = window.localStorage.getItem(LORA_POSITION_KEY) || "开头";

  const state = {
    keyword: "",
    category: "",
    groupFilter: 0,
    sort: SORT_OPTIONS.some((option) => option.value === savedSort)
      ? savedSort
      : DEFAULT_SORT,
    prompts: [],
    categories: [],
    groups: [],
    tags: [],
    selectedTags: [],
    collapsed: new Set(),
    collapsedInitialized: false,
    collapsedSelectedId: 0,
    selectedId: Number(idWidget?.value || 0) || 0,
    editingId: null,
    thumbUrl: "",
    editingGroupId: null,
    groupThumbUrl: "",
    mergeTargetId: null,
    editingTags: [],
    editingVariants: [],
    editingVariantIndex: 0,
    previewPrompt: null,
    previewVariants: [],
    previewVariantIndex: 0,
    fontSize: ["default", "md", "lg", "xl"].includes(savedFontSize)
      ? savedFontSize
      : "default",
    thumbRatio: ["1:1", "4:3", "3:2"].includes(savedThumbRatio)
      ? savedThumbRatio
      : "1:1",
    autoThumb: savedAutoThumb === null ? true : savedAutoThumb === "1",
    loraPosition: ["开头", "结尾"].includes(savedLoraPosition)
      ? savedLoraPosition
      : "开头",
    listScrollTop: 0,
  };

  const root = document.createElement("div");
  root.className = "pb-root";
  root.innerHTML = PANEL_HTML;

  const els = queryElements(root);

  // 自绘滚动条实例在 ctx 就绪后创建，但 applyFontSize 在 ctx 之前就会执行一次，
  // 所以先用可空变量占位，调用处统一用可选调用避免时序问题
  let scrollbar = null;

  // 切换工作流标签时节点 DOM 会隐藏或重挂载，浏览器会把列表 scrollTop 归零。
  // 记住用户实际滚动到的位置，节点重新可见后恢复。
  let listVisible = false;
  let listScrollRestoreFrame = 0;
  let listScrollUnlockFrame = 0;
  let listScrollRestoring = false;
  let listScrollNeedsRestore = false;
  // 首次打开工作流时是否已经把选中项滚动到可视区域
  let initialScrollDone = false;
  // 初始定位的逐帧校正句柄与起点标记：刷新后布局分帧稳定，
  // 到位前发现偏移会预约下一帧复核重写
  let initialScrollFrame = 0;
  let initialScrollStarted = false;
  // 用户最近一次在列表上的主动输入时刻（滚轮/按压/按住拖动），
  // 用于区分"用户滚动"与"浏览器重挂载把 scrollTop 清零"
  let lastUserListInputAt = 0;

  function isListRendered() {
    return els.list.isConnected && els.list.clientHeight > 0;
  }

  function rememberListScroll() {
    if (listScrollRestoring || listScrollNeedsRestore || !isListRendered()) return;
    // 浏览器重挂载/移动节点 DOM（如同帧摘挂、Vue 同尺寸重建容器）会把
    // scrollTop 直接清零，ResizeObserver 观测不到尺寸变化，
    // 若把这个 0 记下来，之后所有恢复都只会恢复到顶部。
    // 用户滚动必然伴随滚轮/拖拽输入，无输入而单帧从深处跳到 0 只会是
    // 浏览器重置：不记录，按记忆值恢复
    if (
      els.list.scrollTop < 1 &&
      state.listScrollTop > 100 &&
      performance.now() - lastUserListInputAt > 250
    ) {
      scheduleListScrollRestore();
      return;
    }
    state.listScrollTop = els.list.scrollTop;
  }

  function markListUserInput() {
    lastUserListInputAt = performance.now();
  }

  // 拖动滚动条时指针悬停区域会产生 buttons>0 的 pointermove，
  // 用它覆盖"拖拽滚动条到顶"这类不产生 wheel/pointerdown 的操作
  function markListDragInput(event) {
    if (event.buttons) lastUserListInputAt = performance.now();
  }

  // 立即恢复滚动位置。ResizeObserver / MutationObserver 回调都发生在浏览器绘制前，
  // 在这里同步写入 scrollTop 才能避免切回标签时先闪一帧顶部内容再跳回
  function restoreListScrollNow() {
    if (!isListRendered()) return false;
    const target = Math.min(
      state.listScrollTop,
      Math.max(0, els.list.scrollHeight - els.list.clientHeight)
    );
    listScrollNeedsRestore = false;
    if (Math.abs(els.list.scrollTop - target) < 1) return true;
    listScrollRestoring = true;
    els.list.scrollTop = target;
    // 位置变了但卡片窗口还停在旧位置：立刻按新位置重算窗口，
    // 避免切回标签的先绘制帧显示错位的卡片
    ctx.updateWindows?.();
    scrollbar?.sync();
    if (!listScrollUnlockFrame) {
      listScrollUnlockFrame = window.requestAnimationFrame(() => {
        listScrollUnlockFrame = 0;
        listScrollRestoring = false;
      });
    }
    return true;
  }

  function scheduleListScrollRestore() {
    listScrollNeedsRestore = true;
    if (restoreListScrollNow()) {
      if (listScrollRestoreFrame) {
        cancelAnimationFrame(listScrollRestoreFrame);
        listScrollRestoreFrame = 0;
      }
      return;
    }
    if (listScrollRestoreFrame) return;
    let attempts = 0;
    const run = () => {
      listScrollRestoreFrame = 0;
      if (restoreListScrollNow()) return;
      // 重挂载后布局可能分帧稳定，连续等待几帧再恢复
      if (attempts < 30) {
        attempts += 1;
        listScrollRestoreFrame = window.requestAnimationFrame(run);
      }
    };
    listScrollRestoreFrame = window.requestAnimationFrame(run);
  }

  els.list.addEventListener("scroll", rememberListScroll, { passive: true });
  els.list.addEventListener("wheel", markListUserInput, { passive: true });
  els.list.addEventListener("pointerdown", markListUserInput);
  // 键盘滚动（列表获得焦点后按方向键/PageDown）不产生 wheel/pointerdown，
  // 一路滚到顶会被误判成"浏览器把位置清零"而弹回，这里一并记为用户输入
  els.list.addEventListener("keydown", markListUserInput);
  els.list.addEventListener("pointermove", markListDragInput, { passive: true });
  // 初始定位完成前的主动滚动/点击视为用户接管，放弃后续校正，不抢滚动条
  els.list.addEventListener("wheel", abandonInitialScroll, { passive: true });
  els.list.addEventListener("pointerdown", abandonInitialScroll);

  // 窗口化：滚动时按帧重算各分组的可视窗口（只对与视口相交的分组增删卡片）。
  // 单独注册，滚动位置记忆（rememberListScroll）保持原逻辑不受影响
  let windowUpdateFrame = 0;
  function scheduleWindowUpdate() {
    if (windowUpdateFrame) return;
    windowUpdateFrame = window.requestAnimationFrame(() => {
      windowUpdateFrame = 0;
      ctx.updateWindows?.();
      // 窗口更新会改占位块高度，scrollHeight 随之变化
      scrollbar?.sync();
    });
  }
  els.list.addEventListener("scroll", scheduleWindowUpdate, { passive: true });

  // 折叠/展开分组会大幅改变 scrollHeight，但不一定派发 scroll 事件，
  // 也没有现成回调点：分组头点击会冒泡到这里，等渲染逻辑改完布局后补一次同步
  function syncScrollbarAfterClick() {
    scrollbar?.sync();
  }
  els.list.addEventListener("click", syncScrollbarAfterClick);

  // 拖动节点改变宽度（或字号/缩略图比例变化）时，按新宽度动态重排卡片标签；
  // rAF 节流，拖拽过程中每帧最多重排一次
  let tagRelayoutFrame = 0;
  function scheduleTagRelayout() {
    if (tagRelayoutFrame) return;
    tagRelayoutFrame = window.requestAnimationFrame(() => {
      tagRelayoutFrame = 0;
      ctx.relayoutTags?.();
      // 重排会重测卡片高度并改写占位块，scrollHeight 随之变化
      scrollbar?.sync();
    });
  }

  // 强刷后 CSS 还在下载时卡片就已经渲染，此时实测的卡片高度偏小会把卡片压扁；
  // 样式就绪后补一次重排，重新实测卡片高度并修正占位块
  const offStylesReady = onStylesReady(() => scheduleTagRelayout());

  function applyFontSize(value) {
    const size = ["default", "md", "lg", "xl"].includes(value) ? value : "default";
    state.fontSize = size;
    root.classList.toggle("pb-font-md", size === "md");
    root.classList.toggle("pb-font-lg", size === "lg");
    root.classList.toggle("pb-font-xl", size === "xl");
    window.localStorage.setItem(FONT_SIZE_KEY, size);
    // 字号变了 chip 宽度跟着变，需要重排标签
    scheduleTagRelayout();
    // 滚动条宽度与滑块最小高度都按字号比例算，比例变了要先让缓存失效再重算
    scrollbar?.invalidate?.();
    scrollbar?.sync();
  }

  function applyThumbRatio(value) {
    const ratio = value === "4:3" || value === "3:2" ? value : "1:1";
    state.thumbRatio = ratio;
    root.classList.toggle("pb-thumb-43", ratio === "4:3");
    root.classList.toggle("pb-thumb-32", ratio === "3:2");
    window.localStorage.setItem(THUMB_RATIO_KEY, ratio);
    // 缩略图宽度变了信息区宽度跟着变，需要重排标签
    scheduleTagRelayout();
  }

  function applyAutoThumb(value) {
    state.autoThumb = Boolean(value);
    window.localStorage.setItem(AUTO_THUMB_KEY, state.autoThumb ? "1" : "0");
  }

  function applyLoraPosition(value) {
    const position = value === "结尾" ? "结尾" : "开头";
    state.loraPosition = position;
    window.localStorage.setItem(LORA_POSITION_KEY, position);
    // 位置通过隐藏控件传给后端节点执行时拼接
    if (loraPositionWidget) loraPositionWidget.value = position;
  }

  function readListOutputsEnabled() {
    if (!listOutputsWidget) return true;
    const value = listOutputsWidget.value;
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "1") return true;
    if (value === "false" || value === "0") return false;
    return true;
  }



  // 切换“列表输出”会增删 list长度 输出插槽，插槽行高把面板顶边往下/往上推，
  // --pb-vue-offset 若等 800ms 轮询才刷新，底部会先错位再跳回（跳变）。
  // 插槽变更后预约一帧重测：rAF 时 Vue 已 flush、布局已稳定，量到的才是新位置。
  // 注意：下方 syncListOutputs 的初始调用发生得很早，此声明必须保持在它之前。
  let vueOffsetRaf = 0;
  function scheduleVueOffsetSync() {
    if (vueOffsetRaf) return;
    vueOffsetRaf = requestAnimationFrame(() => {
      vueOffsetRaf = 0;
      syncVueOffset();
    });
  }

  function isListLengthSlot(slot) {
    if (!slot) return false;
    const text = `${slot.name || ""} ${slot.label || ""} ${slot.localized_name || ""}`;
    return text.includes("list长度");
  }

  // 前两个提示词插槽始终保留，只根据“列表输出”开关切换显示名和输出内容；
  // list长度插槽仅在开启“列表输出”时显示
  function syncListOutputs() {
    const outputs = Array.isArray(node.outputs) ? node.outputs : [];
    const enabled = readListOutputsEnabled();
    const labels = enabled ? LIST_OUTPUT_LABELS : BASE_OUTPUT_LABELS;
    let labelChanged = false;
    for (let i = 0; i < Math.min(outputs.length, labels.length); i += 1) {
      const slot = outputs[i];
      if (!slot) continue;
      if (slot.label !== labels[i] || slot.localized_name !== labels[i]) {
        slot.label = labels[i];
        slot.localized_name = labels[i];
        labelChanged = true;
      }
    }

    let structureChanged = false;
    if (enabled) {
      if (!outputs.some(isListLengthSlot)) {
        if (typeof node.addOutput === "function") {
          node.addOutput("list长度", "INT", {
            label: "list长度",
            localized_name: "list长度",
          });
        } else {
          outputs.push({
            name: "list长度",
            type: "INT",
            label: "list长度",
            localized_name: "list长度",
          });
        }
        structureChanged = true;
      }
    } else {
      for (let i = outputs.length - 1; i >= 0; i -= 1) {
        if (!isListLengthSlot(outputs[i])) continue;
        if (typeof node.removeOutput === "function") {
          node.removeOutput(i);
        } else {
          outputs.splice(i, 1);
        }
        structureChanged = true;
      }
    }

    if (labelChanged) {
      node.setDirtyCanvas?.(true, true);
      app.graph?.setDirtyCanvas?.(true, true);
      node.graph?.trigger?.("node:slot-label:changed", { nodeId: node.id });
    }
    if (structureChanged) {
      node.setDirtyCanvas?.(true, true);
      app.graph?.setDirtyCanvas?.(true, true);
      scheduleVueOffsetSync();
    }
  }

  // “列表输出”开关变化时同步输出插槽显隐
  if (listOutputsWidget) {
    const originalListOutputsCallback = listOutputsWidget.callback;
    listOutputsWidget.callback = function (...args) {
      const result = originalListOutputsCallback?.apply(this, args);
      syncListOutputs();
      return result;
    };
  }

  // 设置存在 localStorage 且按节点实例读入：一个节点改了设置，其余节点
  // 随共享布局轮询（800ms）跟随，无需刷新页面
  function syncSettingsFromStorage() {
    const font = window.localStorage.getItem(FONT_SIZE_KEY) || "default";
    if (font !== state.fontSize) applyFontSize(font);
    const ratio = window.localStorage.getItem(THUMB_RATIO_KEY) || "1:1";
    if (ratio !== state.thumbRatio) applyThumbRatio(ratio);
    const auto = window.localStorage.getItem(AUTO_THUMB_KEY);
    const autoThumb = auto === null ? true : auto === "1";
    if (autoThumb !== state.autoThumb) state.autoThumb = autoThumb;
    const lora = window.localStorage.getItem(LORA_POSITION_KEY) || "开头";
    if (lora !== state.loraPosition) applyLoraPosition(lora);
  }

  applyFontSize(state.fontSize);
  applyThumbRatio(state.thumbRatio);
  applyLoraPosition(state.loraPosition);
  syncListOutputs();

  const ctx = { state, els, root };
  const renderer = createRenderer(ctx);
  const editor = createEditor(ctx);
  Object.assign(ctx, renderer, editor);
  Object.assign(ctx, {
    setStatus,
    applySelection,
    loadAll,
    locateSelected,
    applyFontSize,
    applyThumbRatio,
    applyAutoThumb,
    applyLoraPosition,
  });

  // 原生滚动条滑块高度完全由内容比例决定且无法设下限，数据量大时抓不住，
  // 改用叠加在列表右侧的自绘滚动条；轨道高度与列表一致，误差可忽略
  scrollbar = createScrollbar({
    root,
    list: els.list,
    scrollbar: els.scrollbar,
    thumb: els.scrollbarThumb,
    // 滚动条拖动/翻页由脚本改写 scrollTop，需要按"用户主动输入"记账，
    // 否则滚动位置记忆会把"拖到顶部"误判成浏览器重置而回滚
    onUserInput: markListUserInput,
  });

  // render.js 内部多处通过 ctx.renderList 重渲染（数据变化、筛选、折叠等），
  // 在这里统一补一次同步，避免逐个调用点改动
  const renderListBase = ctx.renderList;
  ctx.renderList = function (...args) {
    const result = renderListBase.apply(this, args);
    scrollbar?.sync();
    return result;
  };

  // 观察列表宽度：拖动节点改变宽度时动态重排标签，
  // 观察 DOM 元素而非依赖 node.onResize，可同时覆盖经典画布与 Vue Nodes 两种模式
  let lastListClientHeight = 0;
  const listResizeObserver = new ResizeObserver(() => {
    const visible = els.list.clientHeight > 0;
    if (!visible) listScrollNeedsRestore = true;
    if (visible && !listVisible) {
      // 首次可见时优先定位到选中项；已定位过则只恢复之前的滚动位置
      scrollToSelectedOnce();
      scheduleListScrollRestore();
    }
    listVisible = visible;
    // 可视高度变化才会改变可见行数，需要重算窗口；宽度变化不影响窗口范围，
    // 拖动宽度时不必每帧重算（重排标签已经足够）
    if (els.list.clientHeight !== lastListClientHeight) {
      lastListClientHeight = els.list.clientHeight;
      scheduleWindowUpdate();
    }
    scheduleTagRelayout();
  });
  listResizeObserver.observe(els.list);

  function setStatus(message, ok = false) {
    els.status.textContent = message || "";
    els.status.classList.toggle("pb-status-ok", Boolean(ok) && Boolean(message));
    // 编辑面板是覆盖层，错误提示同时显示在对应面板头部
    for (const element of [els.editorMessage, els.groupMessage]) {
      if (!element) continue;
      element.textContent = message || "";
      element.title = message || "";
      element.classList.toggle(
        "pb-status-ok",
        Boolean(ok) && Boolean(message)
      );
    }
  }

  // 选中的提示词写到隐藏控件里随工作流保存。通知前端变更跟踪器，
  // 让工作流被标记为已修改：这样未保存的流程也会被持久化，ComfyUI 重启后能恢复选中项
  function markWorkflowChanged() {
    try {
      app.extensionManager?.workflow?.activeWorkflow?.changeTracker?.checkState?.();
    } catch {}
  }

  function applySelection(id, content, negativeContent) {
    state.selectedId = id;
    if (textWidget) textWidget.value = content || "";
    if (negativeTextWidget) negativeTextWidget.value = negativeContent || "";
    if (idWidget) idWidget.value = id;
    ctx.updateSelectionUI();
    app.graph?.setDirtyCanvas(true, true);
    markWorkflowChanged();
  }

  // 并发触发的 loadAll 只认最后一次：旧请求的响应到达时直接丢弃，避免覆盖新数据
  let loadAllSeq = 0;

  async function loadAll() {
    const seq = ++loadAllSeq;
    let results;
    try {
      results = await Promise.all([
        listPrompts({
          keyword: state.keyword,
          category: state.category,
          tags: state.selectedTags,
          sort: state.sort,
          groupId: state.groupFilter,
        }),
        getCategories(),
        getGroups(),
        getTags(),
      ]);
    } catch (error) {
      if (seq === loadAllSeq) setStatus(`加载失败：${error.message}`);
      return;
    }
    if (seq !== loadAllSeq) return;

    const [listResult, categoryResult, groupResult, tagResult] = results;
    state.prompts = listResult.prompts || [];
    state.categories = categoryResult.categories || [];
    state.groups = groupResult.groups || [];
    state.tags = tagResult.tags || [];
    // 恢复工作流时，隐藏控件的值可能在面板初始化之后才回填，
    // 这里补读一次，保证列表里能高亮上次选中的提示词
    const savedId = Number(idWidget?.value || 0) || 0;
    if (savedId && !Number(state.selectedId)) state.selectedId = savedId;
    ctx.applyDefaultCollapse();
    setStatus("");

    ctx.renderGroupFilter();
    ctx.renderTagFilter();
    ctx.renderList();
    ctx.expandSelectedSection();
    scrollToSelectedOnce();
  }

  function findSelectedCard() {
    const id = Number(state.selectedId) || 0;
    if (!id) return null;
    return els.list.querySelector(`.pb-card[data-id="${id}"]`);
  }

  // 把卡片滚动到列表可视区域中间
  function scrollListToCard(card) {
    const listRect = els.list.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    // rect 是屏幕像素，随画布缩放失真；scrollTop 是布局像素。
    // 用 offsetHeight（不受 transform 影响）反推缩放比做校正，否则缩放级别下要点多次才能收敛到位
    const scale =
      (els.list.offsetHeight && listRect.height / els.list.offsetHeight) || 1;
    const delta = (cardRect.top - listRect.top) / scale;
    els.list.scrollTop +=
      delta - (els.list.clientHeight - card.offsetHeight) / 2;
  }

  function cancelInitialScrollRetry() {
    if (initialScrollFrame) {
      cancelAnimationFrame(initialScrollFrame);
      initialScrollFrame = 0;
    }
  }

  // 定位完成后用户再碰列表是正常浏览；只有定位尚未完成时的主动操作
  // 才视为用户接管：放弃后续校正，避免校正循环抢滚动条
  function abandonInitialScroll() {
    if (!initialScrollStarted || initialScrollDone) return;
    initialScrollDone = true;
    cancelInitialScrollRetry();
  }

  // 卡片是否已稳定在列表可视区域内：列表首尾两端的卡片滚不到正中，
  // 可见高度过半即认为到位，避免边界钳制导致校正永远停不下来
  function isCardSettledInView(card) {
    const listRect = els.list.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const overlap =
      Math.min(cardRect.bottom, listRect.bottom) -
      Math.max(cardRect.top, listRect.top);
    return overlap >= Math.min(cardRect.height, listRect.height) / 2;
  }

  // 列表是否处于可滚动状态。Vue 挂载中间态下面板高度未被约束，
  // clientHeight 会等于内容高度：此时无法滚动，且卡片恒在"列表 rect 内"，
  // 写入 scrollTop 与到位校验都会被假象骗过
  function isListScrollable() {
    return els.list.scrollHeight > els.list.clientHeight + 1;
  }

  // 列表是否完整落在浏览器窗口内。内容不足一屏且整体可见时，
  // 所有卡片必然可见，无需滚动即可视为到位
  function isListFullyInWindow() {
    const rect = els.list.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight;
    return rect.top >= 0 && rect.bottom <= vh + 1;
  }

  // 重新打开 ComfyUI 载入工作流时，把上次选中的提示词滚动到可见区域。
  // 到位之后不再因搜索/筛选/增删重新自动滚动，避免打断用户。
  // 刷新后节点高度、Vue 挂载是分帧稳定的，期间写入的 scrollTop 可能被钳制，
  // 同帧重挂载还会把 scrollTop 清零，所以到位前逐帧复核，发现偏移就重写
  function scrollToSelectedOnce(attempt = 0) {
    if (initialScrollDone) return;
    // 已在校正链上时，列表暂时不可渲染/卡片暂时找不到（重挂载中间态）
    // 不算失败，等下一帧再看；约 90 帧（1.5s）仍不到位则放弃，
    // 放弃时必须标记完成，否则后续搜索/筛选触发的 loadAll 会重新自动滚动
    const retry = () => {
      if (attempt >= 90) {
        initialScrollDone = true;
        return;
      }
      if (initialScrollFrame) return;
      initialScrollFrame = window.requestAnimationFrame(() => {
        initialScrollFrame = 0;
        scrollToSelectedOnce(attempt + 1);
      });
    };
    if (!isListRendered()) {
      if (attempt) retry();
      return;
    }
    const card = findSelectedCard();
    if (!card) {
      // 窗口化后卡片只在视口附近的窗口里：目标卡片不在窗口内时先按索引
      // 把它的窗口撑开并滚过去，下一帧再走正常的居中/到位校验
      if (ctx.revealPrompt?.(state.selectedId)) {
        retry();
        return;
      }
      // 数据未加载或选中项不在当前筛选结果里：已经在校正链上时再等几帧
      if (attempt) retry();
      return;
    }
    initialScrollStarted = true;
    // 高度未被约束的挂载中间态（Vue 挂载期间面板被内容撑高）下，
    // scrollTop 恒为 0 且卡片恒在列表 rect 内，写入和校验都会被假象骗过；
    // 列表未完整落在屏幕内时等约束生效后再定位。
    // 节点在屏幕外且内容不足一屏时会重试到上限放弃：本就无需滚动，无影响
    if (!isListScrollable() && !isListFullyInWindow()) {
      retry();
      return;
    }
    scrollListToCard(card);
    state.listScrollTop = els.list.scrollTop;
    listScrollNeedsRestore = false;
    const settled = isCardSettledInView(card);
    if (settled) {
      initialScrollDone = true;
      cancelInitialScrollRetry();
      return;
    }
    retry();
  }

  async function locateSelected() {
    const id = Number(state.selectedId) || 0;
    if (!id) {
      return;
    }

    let prompt = state.prompts.find((item) => Number(item.id) === id);
    if (
      !prompt &&
      (state.keyword || state.category || state.selectedTags.length)
    ) {
      state.keyword = "";
      state.category = "";
      state.selectedTags = [];
      els.search.value = "";
      await loadAll();
      prompt = state.prompts.find((item) => Number(item.id) === id);
    }

    if (!prompt) {
      setStatus("当前提示词不在列表中");
      return;
    }

    ctx.expandSelectedSection();

    // 窗口化后目标卡片可能只在视口附近的窗口里，先按索引滚过去让它进入 DOM
    let card = findSelectedCard();
    if (!card) {
      ctx.revealPrompt?.(id);
      card = findSelectedCard();
    }
    if (!card) {
      setStatus("当前提示词不在列表中");
      return;
    }

    setStatus("");

    scrollListToCard(card);

    card.classList.add("pb-locate");
    window.setTimeout(() => card.classList.remove("pb-locate"), 1200);
  }

  // ---- 生成图自动回填缩略图 ----
  // 监听 ComfyUI 的 executed 事件：一批图生成完后自动回填缩略图
  // 普通输出模式只回填当前激活子项；连接了 list 输出时按子项顺序逐个回填
  const handledPromptIds = new Set();
  let backfillQueue = Promise.resolve();
  // list 模式下同一轮运行可能由循环/子图逐项触发多次 executed，
  // 只认首个保存节点（display_node 相同）的事件，避免多个保存节点重复回填
  let listRunPromptId = null;
  let listRunBaseNode = null;
  let listRunEventIndex = 0;
  // list 模式下每个子项各发一次 executed，每次都拉同一个提示词详情会变成
  // 「子项数 × 详情请求」。按 运行 prompt_id + 目标提示词 缓存详情，
  // 回填后同步更新缓存里的缩略图，后续事件不会重复上传
  let listRunDetail = null;
  let listRunDetailKey = "";

  function enqueueBackfill(task) {
    backfillQueue = backfillQueue.then(task).catch(() => {});
  }

  async function uploadGeneratedImage(info) {
    const params = new URLSearchParams({
      filename: info.filename,
      subfolder: info.subfolder || "",
      type: info.type || "output",
    });
    const response = await comfyApi.fetchApi(`/view?${params}`);
    if (!response.ok) return "";
    const blob = await response.blob();
    const file = new File([blob], info.filename, {
      type: blob.type || "image/png",
    });
    const result = await uploadImage(file);
    return String(result?.url || "").trim();
  }

  async function backfillListThumbnails(
    targetId,
    prompt,
    images,
    expanded,
    eventIndex,
    runKey
  ) {
    let detail;
    if (listRunDetail && listRunDetailKey === runKey) {
      detail = listRunDetail;
    } else {
      detail = (await getPrompt(targetId)).prompt;
      listRunDetail = detail;
      listRunDetailKey = runKey;
    }
    const variants = Array.isArray(detail?.variants) ? detail.variants : [];
    if (!variants.length) return;

    let activeChanged = false;
    // 每个子项单独一次 executed 的情况：
    // 1) 循环/子图展开（如 43.0.0.0_55）
    // 2) 列表输出直接驱动下游节点，ComfyUI 按列表项拆成多次执行
    const perItem = expanded || images.length < variants.length;
    if (perItem) {
      // 事件顺序对应子项顺序；已有缩略图的子项直接跳过，不能把后面的图错填到它上面
      const index = eventIndex;
      if (index < 0 || index >= variants.length) return;
      if (String(variants[index]?.thumbnail || "").trim()) return;
      const url = await uploadGeneratedImage(images[0]);
      if (!url) return;
      const updated = await setPromptThumbnail(targetId, url, index);
      // 缓存里的子项同步写上，同一轮后续事件据此判断"已有缩略图"而跳过
      variants[index].thumbnail = url;
      if (index === Number(prompt.active_index || 0)) {
        prompt.thumbnail = updated?.prompt?.thumbnail || url;
        activeChanged = true;
      }
    } else {
      // 单次 executed 包含整个列表的生成图，每个子项取对应批次的第 1 张；
      // 列表输出包含所有子项，映射按完整子项顺序计算，已有缩略图的跳过
      const step = Math.max(1, Math.floor(images.length / variants.length));
      for (let index = 0; index < variants.length; index += 1) {
        if (String(variants[index]?.thumbnail || "").trim()) continue;
        const info = images[index * step];
        if (!info) continue;
        const url = await uploadGeneratedImage(info);
        if (!url) continue;
        const updated = await setPromptThumbnail(targetId, url, index);
        variants[index].thumbnail = url;
        if (index === Number(prompt.active_index || 0)) {
          prompt.thumbnail = updated?.prompt?.thumbnail || url;
          activeChanged = true;
        }
      }
    }
    if (activeChanged) ctx.renderList();
  }

  async function backfillSingleThumbnail(targetId, prompt, images) {
    if (String(prompt.thumbnail || "").trim()) return;
    const url = await uploadGeneratedImage(images[0]);
    if (!url) return;
    // 异步等待期间用户可能已手动设置了缩略图，回填前再确认一次
    if (String(prompt.thumbnail || "").trim()) return;

    const updated = await setPromptThumbnail(targetId, url);
    prompt.thumbnail = updated?.prompt?.thumbnail || url;
    ctx.renderList();
  }

  async function backfillThumbnail(images, info) {
    const targetId = Number(info.targetId) || 0;
    if (!targetId) return;
    // 本地列表里找不到（被筛选条件排除）时无法判断它有没有缩略图，保守跳过
    const prompt = state.prompts.find((item) => Number(item.id) === targetId);
    if (!prompt) return;
    const validImages = images.filter((item) => item && item.filename);
    if (!validImages.length) return;

    if (!info.listMode) {
      await backfillSingleThumbnail(targetId, prompt, validImages);
      return;
    }

    const promptId = info.promptId || "__default__";
    const rawNode = String(info.node || "");
    let baseNode = String(info.displayNode || rawNode);
    // 循环/子图展开节点形如 43.0.0.0_55，其基础保存节点是末尾的 55
    if (/^\d+(?:\.\d+)+_\d+$/.test(rawNode)) {
      baseNode = rawNode.slice(rawNode.lastIndexOf("_") + 1);
    }
    if (promptId !== listRunPromptId) {
      listRunPromptId = promptId;
      listRunBaseNode = baseNode;
      listRunEventIndex = 0;
    } else if (baseNode && listRunBaseNode && baseNode !== listRunBaseNode) {
      return;
    }
    const eventIndex = listRunEventIndex;
    listRunEventIndex += 1;
    await backfillListThumbnails(
      targetId,
      prompt,
      validImages,
      info.expanded,
      eventIndex,
      `${promptId}|${targetId}`
    );
  }

  function onExecuted(event) {
    if (!state.autoThumb) return;
    // 节点被禁用或旁路时，其选中的提示词并未参与本次生成，不回填
    if (DISABLED_MODES.has(Number(node.mode) || 0)) return;
    const detail = event?.detail;
    // 动画类保存节点（如 VHS）的产物在 gifs 键下，结构同为 {filename, subfolder, type}
    const output = detail?.output || {};
    const images = output.images || output.gifs;
    if (!Array.isArray(images) || !images.length) return;
    const targetId = Number(state.selectedId) || 0;
    if (!targetId) return;
    const listMode = readListOutputsEnabled();
    const promptId = detail.prompt_id;
    // 普通输出模式下同一次队列运行里多个保存节点会各发一次 executed，
    // 按 prompt_id 只处理首次；list 模式下循环/子图每项都会发一次，需要逐次处理
    if (!listMode && promptId) {
      if (handledPromptIds.has(promptId)) return;
      // 集合定期修剪，避免长时间运行无限增长
      if (handledPromptIds.size > 50) handledPromptIds.clear();
      handledPromptIds.add(promptId);
    }
    const nodeText = String(detail.node || "");
    const info = {
      listMode,
      targetId,
      promptId,
      node: detail.node,
      displayNode: detail.display_node,
      expanded: Boolean(
        nodeText &&
          ((detail.display_node &&
            nodeText !== String(detail.display_node)) ||
            /^\d+(?:\.\d+)+_\d+$/.test(nodeText))
      ),
    };
    enqueueBackfill(() => backfillThumbnail(images, info));
  }

  comfyApi.addEventListener("executed", onExecuted);

  // 节点被禁用（2）或旁路（4）时，面板跟随变暗
  const DISABLED_MODES = new Set([2, 4]);
  let lastNodeMode;

  function syncDisabledState() {
    const mode = Number(node.mode) || 0;
    if (mode === lastNodeMode) return;
    lastNodeMode = mode;
    // Nodes 2.0 下 ComfyUI 会给整个节点统一降低不透明度，这里不再重复处理
    root.classList.toggle(
      "pb-disabled",
      !isVueNodesMode() && DISABLED_MODES.has(mode)
    );
  }

  // Nodes 2.0（Vue 节点）下节点高度由内容撑开，需要把面板高度限制在节点高度内
  let lastVueMode;

  function isVueNodesMode() {
    if (root.closest("[data-node-id]")) return true;
    try {
      const value = app.extensionManager?.setting?.get?.("Comfy.VueNodes.Enabled");
      if (typeof value === "boolean") return value;
    } catch {
      // 忽略旧版本不支持该 API 的情况
    }
    try {
      return Boolean(
        app.ui?.settings?.getSettingValue?.("Comfy.VueNodes.Enabled")
      );
    } catch {
      return false;
    }
  }

  function applyTheme(light) {
    root.classList.toggle("pb-light", light);
    renderer.hoverPreview.classList.toggle("pb-light", light);
  }

  function syncPanelLayout() {
    const vue = isVueNodesMode();
    if (vue === lastVueMode) return;
    lastVueMode = vue;
    root.classList.toggle("pb-vue-node", vue);
    // 渲染模式切换后重新评估禁用样式
    lastNodeMode = undefined;
    syncVueOffset();
  }

  // 测量缓存：切换工作流标签时 Vue 节点会销毁重建（重挂载），新元素内部的
  // 插槽行、面板位置是分帧稳定的。lastNodeEl 用于识别重挂载，元素更换后
  // 预约两帧再重测，等布局稳定；lastOffsetPx 缓存顶部偏移实测值，供下方
  // MutationObserver 在样式被前端重写时补回。
  let lastNodeEl = null;
  let lastOffsetPx = 0;
  // --pb-node-h 只是首帧兜底（前端尚未提供 --node-height 时避免面板闪缩）。
  // 内联的 --pb-node-h 优先级高于样式表里的 var(--node-height) 缺省值，
  // 若在标签页隐藏期间（读不到 --node-height）写下它，切回时会盖住真实高度，
  // 面板矮一截、底部边距跳变，要等下次同步移除才恢复。
  // 所以一旦见过真实的 --node-height，就永远不再写兜底值。
  let sawComfyHeight = false;

  // 前端重挂载（切换工作流标签）时会重写面板元素的行内样式，实测
  // --pb-vue-offset 被一并清掉，面板在下次重测前失去顶部预留（跳变）。
  // MutationObserver 在同一任务的微任务阶段（浏览器下一次绘制之前）
  // 用缓存值补回，再预约完整重测兜底。我们自己写入变量也会触发回调，
  // 此时变量仍在，直接返回，不会循环。
  const styleObserver = new MutationObserver(() => {
    if (!root.classList.contains("pb-vue-node")) return;
    if (root.style.getPropertyValue("--pb-vue-offset")) return;
    if (lastOffsetPx) {
      root.style.setProperty("--pb-vue-offset", `${lastOffsetPx}px`);
    }
    scheduleVueOffsetSync();
    scheduleListScrollRestore();
  });
  styleObserver.observe(root, { attributes: true, attributeFilter: ["style"] });

  function syncVueOffset() {
    if (!root.classList.contains("pb-vue-node")) {
      root.style.removeProperty("--pb-node-h");
      return;
    }

    const nodeEl = root.closest("[data-node-id]");

    // 首帧 ComfyUI 尚未提供 --node-height，先用节点实际高度兜底，避免面板先按最小高度绘制露出灰块
    const comfyHeight = nodeEl
      ? getComputedStyle(nodeEl).getPropertyValue("--node-height").trim()
      : "";
    if (comfyHeight) {
      sawComfyHeight = true;
      root.style.removeProperty("--pb-node-h");
    } else if (!sawComfyHeight && node.size?.[1]) {
      root.style.setProperty("--pb-node-h", `${node.size[1]}px`);
    }

    if (!nodeEl) return;

    // 节点元素更换 = 发生了重挂载（如切回工作流标签）：首帧布局未稳，
    // 预约两帧后重测；rAF 回调里元素已相同，不会重复预约
    if (nodeEl !== lastNodeEl) {
      lastNodeEl = nodeEl;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          syncVueOffset();
          scheduleListScrollRestore();
        })
      );
    }

    const nodeRect = nodeEl.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    if (!nodeRect.height || !rootRect.height) return;

    // 面板顶部到节点顶部的距离包含标题栏、内边距和隐藏控件行，
    // 除以缩放比例后换算为 CSS 像素，避免画布缩放时偏移失准
    const scale = nodeEl.offsetHeight
      ? nodeRect.height / nodeEl.offsetHeight
      : 1;
    const topDelta = (rootRect.top - nodeRect.top) / (scale || 1);
    const offset = Math.min(200, Math.max(24, Math.round(topDelta + 6)));
    root.style.setProperty("--pb-vue-offset", `${offset}px`);
    lastOffsetPx = offset;
    // 顶部偏移变化（首次挂载、字号切换、列表输出开关增删插槽）后，
    // 同步把节点高度补到新下限，避免面板 CSS min-height 兜底时底边超出节点
    clampVueNodeHeight();
  }

  // 节点整体最小高度 = 面板顶部偏移 + 面板最小可用高(380，与 CSS
  // min-height 一致)。让节点下限与面板布局约束保持一致：
  // 手动拖到最小高度时，面板恰好 380；切换列表输出增删插槽后偏移增大，
  // 下限同步增大，节点被顶到新下限。
  function vueMinNodeHeight() {
    if (!root.classList.contains("pb-vue-node")) return 0;
    const offset = parseFloat(root.style.getPropertyValue("--pb-vue-offset")) || 0;
    // 首次测量完成前不施加限制，避免用错误初值钳制节点
    if (!offset) return 0;
    return offset + 380;
  }

  // 插槽增删导致布局变化后（rAF 重测完偏移），把节点顶到新下限。
  // 只增不减：用户手动拖大的尺寸不受影响。
  function clampVueNodeHeight() {
    const minH = vueMinNodeHeight();
    if (!minH || !node.size || typeof node.setSize !== "function") return;
    if (node.size[1] < minH) {
      node.setSize([node.size[0], minH]);
    }
  }

  let searchTimer = null;
  els.search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.keyword = els.search.value.trim();
      loadAll();
    }, 250);
  });

  // 收起状态下用鼠标点击（典型场景：点原生 X 清空）时，若 focus 同步展开会把 X
  // 从鼠标下挪走导致清空点不中；先记 pending，等本次点击完成后再展开
  let searchExpandPending = false;
  // 自己跟踪焦点状态，不用 document.activeElement（Shadow DOM 下拿到的是宿主元素）
  let searchFocused = false;
  // 收起动画进行中若重新聚焦，用 token 作废挂起的收尾，避免展开态被误摘除
  let searchCollapseToken = 0;

  // 展开搜索框，右边缘刚好对齐排序按钮（随字号与节点宽度自适应）；
  // 展开态由 pb-expanded 类驱动，宽度从当前像素值平滑过渡到目标值
  function expandSearch() {
    searchCollapseToken += 1;
    const box = els.search.parentElement;
    const input = els.search;
    // 过渡起点：当前实际宽度（收起宽，或收起动画进行到一半的中间值）
    const from = input.offsetWidth || box.offsetWidth;
    box.classList.add("pb-expanded");
    const rootRect = root.getBoundingClientRect();
    const scale = root.offsetWidth ? rootRect.width / root.offsetWidth : 0;
    if (!scale) return;
    const boxRect = box.getBoundingClientRect();
    const sortRect = els.sortBtn.getBoundingClientRect();
    const target = Math.max((sortRect.right - boxRect.left) / scale, box.offsetWidth);
    if (Math.abs(target - from) < 1) {
      input.style.width = `${target}px`;
      return;
    }
    // 先固定到当前像素宽，强制 reflow 后再设目标宽，让 transition 接管中间过程
    input.style.width = `${from}px`;
    void input.offsetWidth;
    input.style.width = `${target}px`;
  }

  function collapseSearch() {
    searchExpandPending = false;
    const box = els.search.parentElement;
    const input = els.search;
    if (!box.classList.contains("pb-expanded")) return;
    const token = ++searchCollapseToken;
    // 先过渡到收起槽位的像素宽；结束后再摘除展开态，交还 CSS 的 100% 宽度
    input.style.width = `${box.offsetWidth}px`;
    const finish = () => {
      input.removeEventListener("transitionend", onEnd);
      if (token !== searchCollapseToken) return;
      box.classList.remove("pb-expanded");
      input.style.width = "";
    };
    const onEnd = (event) => {
      if (event.propertyName === "width") finish();
    };
    input.addEventListener("transitionend", onEnd);
    // 宽度没变化时不会触发 transitionend，用超时兜底
    window.setTimeout(finish, 260);
  }

  els.search.addEventListener("pointerdown", () => {
    if (!els.search.parentElement.classList.contains("pb-expanded")) {
      searchExpandPending = true;
    }
  });

  function finishSearchExpand() {
    if (!searchExpandPending) return;
    searchExpandPending = false;
    if (searchFocused) expandSearch();
  }

  // 多个事件兜底，任何一条事件链通路都能完成"点击结束后展开"
  window.addEventListener("pointerup", finishSearchExpand);
  window.addEventListener("pointercancel", finishSearchExpand);
  window.addEventListener("mouseup", finishSearchExpand);
  els.search.addEventListener("click", finishSearchExpand);

  els.search.addEventListener("focus", () => {
    searchFocused = true;
    // 键盘 Tab 聚焦立即展开；鼠标点击等本次点击完成后再展开
    if (!searchExpandPending) expandSearch();
  });
  els.search.addEventListener("blur", () => {
    searchFocused = false;
    collapseSearch();
  });

  function closeFilterMenus(except = null) {
    for (const menu of [els.groupFilterMenu, els.tagMenu, els.sortMenu]) {
      if (menu !== except) menu.hidden = true;
    }
  }

  const FILTERS = [
    [els.groupFilterBtn, els.groupFilterMenu],
    [els.tagBtn, els.tagMenu],
    [els.sortBtn, els.sortMenu],
  ];

  for (const [button, menu] of FILTERS) {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      closeFilterMenus(menu);
      menu.hidden = !menu.hidden;
    });
  }

  document.addEventListener("click", (event) => {
    for (const [button, menu] of FILTERS) {
      if (
        !menu.hidden &&
        !button.contains(event.target) &&
        !menu.contains(event.target)
      ) {
        menu.hidden = true;
      }
    }
  });

  editor.bindEvents();

  els.locate.addEventListener("click", () => locateSelected());

  for (const eventName of [
    "wheel",
    "pointerdown",
    "mousedown",
    "dblclick",
    "contextmenu",
  ]) {
    root.addEventListener(eventName, (event) => event.stopPropagation());
  }

  root.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      // 确认框在最上层，优先关闭并视为取消，避免其 Promise 悬挂、下层面板先被关掉
      if (!els.confirm.hidden) {
        ctx.closeConfirm(false);
      } else if (!els.preview.hidden) {
        ctx.closePreview();
      } else if (!els.stats.hidden) {
        ctx.closeStats();
      } else if (!els.groupEditor.hidden) {
        ctx.closeGroupEditor();
      } else {
        ctx.closeEditor();
      }
    }
  });

  node.addDOMWidget("pb_panel", "pb_panel", root, {
    serialize: false,
    hideOnZoom: false,
    getMinHeight: () => 380,
    getMaxHeight: () => 100000,
    // 节点尺寸未知时先按最小高度绘制，避免刷新恢复工作流时先撑高再缩回
    getHeight: () => Math.max(380, (node.size?.[1] ?? 0) - 96),
  });

  // 鼠标位于节点范围内时拦截滚轮，避免触发 ComfyUI 画布缩放，同时保留内部列表滚动
  function isPointerInsideNode(event) {
    const vueNode = root.closest("[data-node-id]");
    if (vueNode) {
      const rect = vueNode.getBoundingClientRect();
      return (
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      );
    }
    const rect = root.getBoundingClientRect();
    const pad = 8;
    return (
      event.clientX >= rect.left - pad &&
      event.clientX <= rect.right + pad &&
      event.clientY >= rect.top - 40 &&
      event.clientY <= rect.bottom + pad
    );
  }

  function handleWheelCapture(event) {
    if (!isPointerInsideNode(event)) return;
    // 捕获阶段就 stopPropagation，节点内其它 wheel 监听一律收不到，
    // 其中也包括列表自己的 markListUserInput：不在这里补记，
    // 滚轮滚到顶部就会被 rememberListScroll 误判成"浏览器把位置清零"并弹回
    markListUserInput();
    // 滚轮落在自绘滚动条那条 12px 窄轨道上时目标不是列表，浏览器不会滚列表，
    // 所以必须在这里直接转发，否则"鼠标移到右边滚不动"
    if (event.deltaY && els.scrollbar.contains(event.target)) {
      els.list.scrollTop += event.deltaY;
    }
    event.stopPropagation();
  }

  window.addEventListener("wheel", handleWheelCapture, {
    capture: true,
    passive: true,
  });

  // 切换 Nodes 2.0 开关不会重建节点，用轻量轮询确保样式能及时切换；
  // 多个节点实例共享同一个定时器，主题探测由调度器统一提供
  syncPanelLayout();
  applyTheme(detectLightTheme());
  syncVueOffset();
  // 控件挂载后标题栏高度才可测量，启动阶段逐帧校正，把首帧尺寸偏差压缩到 1~2 帧
  let vueSyncFrames = 0;
  // 节点移除后不能继续跑：此时面板已脱离文档，测量全是 0，纯属白耗帧
  let vueSyncStopped = false;
  function vueSyncBurst() {
    if (vueSyncStopped) return;
    syncVueOffset();
    vueSyncFrames += 1;
    if (vueSyncFrames < 90) window.requestAnimationFrame(vueSyncBurst);
  }
  window.requestAnimationFrame(vueSyncBurst);
  const syncLayout = (light) => {
    syncPanelLayout();
    syncDisabledState();
    applyTheme(light);
    syncVueOffset();
    syncSettingsFromStorage();
    syncListOutputs();
    // 控件值可能晚于面板初始化、onConfigure、首次 loadAll 才回填：
    // 初始定位还没执行过时，轮询补读一次选中项并重新定位
    if (!initialScrollStarted && !initialScrollDone) {
      const backfilledId = Number(idWidget?.value || 0) || 0;
      if (backfilledId && backfilledId !== Number(state.selectedId)) {
        state.selectedId = backfilledId;
        if (state.prompts.length) {
          state.collapsedInitialized = false;
          ctx.applyDefaultCollapse();
          ctx.renderList();
          ctx.updateSelectionUI();
          scrollToSelectedOnce();
        }
      }
    }
    // 浏览器重挂载若未派发 scroll 事件，scroll 守卫观察不到，但列表实际
    // 停在顶部而记忆值仍是深处位置。轮询兜底校对：差异成立且近期无用户
    // 输入时按记忆值恢复（恢复内部会对 maxScroll 钳制，内容真变短时无副作用）
    if (
      isListRendered() &&
      els.list.scrollTop < 1 &&
      state.listScrollTop > 100 &&
      els.list.scrollHeight > els.list.clientHeight + 1 &&
      performance.now() - lastUserListInputAt > 250
    ) {
      scheduleListScrollRestore();
    }
  };
  registerLayoutSync(syncLayout);

  const originalOnRemoved = node.onRemoved;
  node.onRemoved = function () {
    comfyApi.removeEventListener("executed", onExecuted);
    window.removeEventListener("wheel", handleWheelCapture, true);
    window.removeEventListener("pointerup", finishSearchExpand);
    window.removeEventListener("pointercancel", finishSearchExpand);
    window.removeEventListener("mouseup", finishSearchExpand);
    if (vueOffsetRaf) {
      cancelAnimationFrame(vueOffsetRaf);
      vueOffsetRaf = 0;
    }
    if (listScrollRestoreFrame) {
      cancelAnimationFrame(listScrollRestoreFrame);
      listScrollRestoreFrame = 0;
    }
    if (listScrollUnlockFrame) {
      cancelAnimationFrame(listScrollUnlockFrame);
      listScrollUnlockFrame = 0;
    }
    cancelInitialScrollRetry();
    vueSyncStopped = true;
    offStylesReady();
    els.list.removeEventListener("scroll", rememberListScroll);
    els.list.removeEventListener("wheel", markListUserInput);
    els.list.removeEventListener("pointerdown", markListUserInput);
    els.list.removeEventListener("keydown", markListUserInput);
    els.list.removeEventListener("pointermove", markListDragInput);
    els.list.removeEventListener("wheel", abandonInitialScroll);
    els.list.removeEventListener("pointerdown", abandonInitialScroll);
    els.list.removeEventListener("scroll", scheduleWindowUpdate);
    els.list.removeEventListener("click", syncScrollbarAfterClick);
    scrollbar?.destroy();
    if (windowUpdateFrame) {
      cancelAnimationFrame(windowUpdateFrame);
      windowUpdateFrame = 0;
    }
    styleObserver.disconnect();
    unregisterLayoutSync(syncLayout);
    listResizeObserver.disconnect();
    // hoverPreview 挂在 document.body 上，不随节点一起移除，需要手动清理
    renderer.hoverPreview.remove();
    if (tagRelayoutFrame) {
      window.cancelAnimationFrame(tagRelayoutFrame);
      tagRelayoutFrame = 0;
    }
    return originalOnRemoved?.apply(this, arguments);
  };

  const MIN_WIDTH = 600;

  if (!node.size || node.size[0] < MIN_WIDTH) {
    node.setSize([MIN_WIDTH, 560]);
  }

  const originalOnResize = node.onResize;
  node.onResize = function (size) {
    // 先跑原实现（可能是别处已有的尺寸/比例逻辑），再按面板最小尺寸钳制，
    // 直接覆盖会静默吞掉它
    const result = originalOnResize?.apply(this, arguments);
    if (size[0] < MIN_WIDTH) size[0] = MIN_WIDTH;
    // 高度下限与面板布局约束同步钳制：拖到最小高度时节点直接停住，
    // 不会出现先到位、随后又被撑高的跳变
    const minH = vueMinNodeHeight();
    if (minH && size[1] < minH) size[1] = minH;
    return result;
  };

  const originalOnAdded = node.onAdded;
  node.onAdded = function () {
    const result = originalOnAdded?.apply(this, arguments);
    syncListOutputs();
    return result;
  };

  const originalOnConfigure = node.onConfigure;
  node.onConfigure = function () {
    const result = originalOnConfigure?.apply(this, arguments);
    if (node.size && node.size[0] < MIN_WIDTH) {
      node.size[0] = MIN_WIDTH;
    }
    state.selectedId = Number(idWidget?.value || 0) || 0;
    if (
      state.prompts.length &&
      state.collapsedInitialized &&
      Number(state.selectedId) !== state.collapsedSelectedId
    ) {
      state.collapsedInitialized = false;
      ctx.applyDefaultCollapse();
      ctx.renderList();
      // 控件值晚于数据加载回填时，此前的初始定位不可能成功（selectedId 还是 0），
      // 列表重排后按新回填的选中项重新打开初始定位
      initialScrollDone = false;
      cancelInitialScrollRetry();
      scrollToSelectedOnce();
    }
    ctx.updateSelectionUI();
    syncDisabledState();
    syncPanelLayout();
    syncVueOffset();
    syncListOutputs();
    return result;
  };

  const originalOnDrawForeground = node.onDrawForeground;
  node.onDrawForeground = function () {
    const result = originalOnDrawForeground?.apply(this, arguments);
    syncDisabledState();
    syncPanelLayout();
    return result;
  };

  ctx.renderSort();
  syncDisabledState();
  syncPanelLayout();
  loadAll();
}

app.registerExtension({
  name: "PromptBox.Panel",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = onNodeCreated?.apply(this, arguments);
      if (!this.__pbPanelReady) {
        this.__pbPanelReady = true;
        setupNode(this);
      }
      return result;
    };
  },
});
