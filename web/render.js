// 列表与筛选渲染
import { setPromptActive, setPromptFavorite } from "./api.js";
import {
  DEFAULT_CATEGORY,
  DEFAULT_SORT,
  SORT_KEY,
  SORT_OPTIONS,
  buildTagChip,
  makeButton,
  resolveThumb,
  sectionKeyOf,
} from "./utils.js";

export function createRenderer(ctx) {
  const { state, els } = ctx;

  const sectionCache = new Map();

  // 卡片固定高度 + 固定间距：窗口化后上下占位块要靠「每行高度」撑起滚动高度，
  // 所以卡片高度统一写成 --pb-card-h（见 measureCardHeight），间距也从 flex gap
  // 改成卡片自身 margin-bottom，保证 step = 卡片高 + 间距 恒为常量
  const CARD_GAP = 6; // 必须与 CSS 中 .pb-card 的 margin-bottom 一致
  const DEFAULT_CARD_H = 120; // 与 CSS 里 --pb-card-h 的缺省值一致
  // 实测后多留 2px：有/无负向提示词的卡片自然高度差 1~2px，留余量避免内容被裁
  const CARD_H_MARGIN = 2;

  let _cardH = 0;
  // 上次实测用的字号/缩略图比例签名：只有它变了才重新实测，避免每帧量布局
  let _cardKey = "";

  // Canvas 文本测量 + pb-root 变量缓存（不依赖 measureEl，不会被 body 上缺失的 CSS 变量坑）
  const _canvas = document.createElement("canvas");
  const _mctx = _canvas.getContext("2d");

  let _fontScale = 1;
  let _thumbW = 100;
  let _actionsWidth = 80;

  // 读 computed style 有开销，只在渲染入口（renderList / relayoutTags）调用一次，
  // 构建卡片时直接用缓存值，避免每张卡片都 getComputedStyle
  function refreshMetrics() {
    const root = els.list.closest(".pb-root") || document.querySelector(".pb-root");
    if (!root) return;
    const cs = getComputedStyle(root);
    // chipWidth 只用于卡片标签，读卡片专属比例（特大档位下与全局比例不同）
    _fontScale =
      parseFloat(cs.getPropertyValue("--pb-card-font-scale")) ||
      parseFloat(cs.getPropertyValue("--pb-font-scale")) ||
      1;
    const tw = cs.getPropertyValue("--pb-thumb-w");
    _thumbW = parseInt(tw, 10) || 100;
  }

  function textWidth(text, fontSize = 12) {
    _mctx.font = `${fontSize}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    return _mctx.measureText(String(text)).width;
  }

  // 标签会跨卡片重复出现，按 字号|文本 缓存宽度，拖动 resize 高频重排时避免重复测量
  const _chipWidthCache = new Map();

  function chipWidth(name) {
    // .pb-chip padding: 1px 6px → 左右各 6px = +12
    const key = `${_fontScale}|${name}`;
    let width = _chipWidthCache.get(key);
    if (width === undefined) {
      width = textWidth(name, 12 * _fontScale) + 12;
      _chipWidthCache.set(key, width);
    }
    return width;
  }

  function measureInfoWidth() {
    const sampleCard = els.list.querySelector(".pb-card");
    if (sampleCard) {
      const info = sampleCard.querySelector(".pb-info");
      if (info && info.clientWidth > 0) return info.clientWidth;
    }
    // 没已渲染 card 时估算：pb-root padding 10*2 + card padding 6*2 + thumb + grid gap(8+12) + actions 80
    const listW = els.list.clientWidth || 600;
    const thumb = _thumbW;
    return listW - 12 - (listW >= 600 ? 80 : 60) - thumb;
  }

  // 批量建卡片（窗口更新）时复用同一轮量到的宽度：
  // 在写阶段逐张读 clientWidth 会反复触发强制重排
  let _infoW = 0;
  let _infoWActive = false;

  function getInfoWidth() {
    return _infoWActive ? _infoW : measureInfoWidth();
  }

  function cardHeight() {
    return _cardH || DEFAULT_CARD_H;
  }

  function cardStep() {
    return cardHeight() + CARD_GAP;
  }

  // 卡片自然高度实测：离屏拼 1~2 张真实卡片（有/无负向各一张）量 offsetHeight，
  // 取最大值加余量写成固定高度，占位块才能按固定步长精确撑起滚动高度。
  // 卡片内容都是固定行数截断（标题 1 行、内容 5~6 行、负向 1 行、标签 1 行），
  // 高度与宽度无关，所以拖动节点宽度不必重测，只有字号/缩略图比例变化才重测。
  function measureCardHeight() {
    const root =
      els.list.closest(".pb-root") || document.querySelector(".pb-root");
    if (!root) return false;
    const cs = getComputedStyle(root);
    // 样式表尚未生效（刚强刷、CSS 还在下载）时卡片没有 padding/grid，
    // 量出来只有几十像素，一旦写进 --pb-card-h 就会把卡片永久压扁：
    // 读不到 CSS 里的默认值就说明规则还没应用，本次直接放弃测量
    if (!cs.getPropertyValue("--pb-card-h").trim()) return false;
    const key = [
      cs.getPropertyValue("--pb-card-font-scale"),
      cs.getPropertyValue("--pb-thumb-w"),
      cs.getPropertyValue("--pb-thumb-h"),
    ].join("|");
    if (key === _cardKey) return false;

    // 样本固定成「有负向 + 有标签」的最坏情况，不依赖当前数据：
    // 数据未加载时旧的空样本兜底只有标题和正文，量出来缺负向行与标签行
    //（矮约 38px），一旦连同 _cardKey 一起缓存就不会再重测，卡片被永久压扁。
    // 正文有 min-height（6 行 / 带负向 5 行），高度与内容长度、宽度无关
    const samples = [
      {
        id: 0,
        title: "测量标题",
        content: "测量正文",
        negative_content: "测量负向提示词",
        tags: ["测量标签"],
      },
    ];

    const probe = document.createElement("div");
    probe.className = "pb-measure";
    probe.style.width = `${Math.max(240, els.list.clientWidth || 600)}px`;
    root.appendChild(probe);
    let max = 0;
    for (const sample of samples) {
      const card = buildCard(sample);
      probe.appendChild(card);
      max = Math.max(max, card.offsetHeight);
    }
    probe.remove();
    // 面板还没挂进文档时量不到高度：保留旧值，下次渲染再测
    if (max <= 0) return false;

    _cardKey = key;
    _cardH = Math.round(max) + CARD_H_MARGIN;
    root.style.setProperty("--pb-card-h", `${_cardH}px`);
    return true;
  }

  // 按可用宽度给一行标签排布 chip，放不下的折叠为 +N
  function layoutTagRow(tagRow, tags, infoW) {
    const GAP = 4;

    // 先算：不放 plus 的情况下，所有 chip 能不能一行放下
    let totalAll = 0;
    for (const tag of tags) {
      totalAll += chipWidth(tag);
    }
    totalAll += (tags.length - 1) * GAP; // N 个 chip 有 (N-1) 个 gap

    let shownCount = tags.length;
    let hiddenCount = 0;

    if (totalAll > infoW) {
      // 必须截断。先保守用 "+88" 预留空间算 shownCount
      const plusMaxW = chipWidth("+88");
      shownCount = 0;
      let sumW = 0;
      for (const tag of tags) {
        const w = chipWidth(tag);
        const nextCount = shownCount + 1;
        // 占位 = ΣchipW + nextCount*gap(chip间) + gap(chip-plus) + plusW
        const need = sumW + w + nextCount * GAP + plusMaxW;
        if (need > infoW) break;
        sumW += w;
        shownCount = nextCount;
      }

      // 真实 "+N" 可能比 "+88" 窄，再试能不能多塞一个
      const realPlusW = chipWidth(`+${tags.length - shownCount}`);
      if (realPlusW < plusMaxW) {
        for (let i = shownCount; i < tags.length; i++) {
          const w = chipWidth(tags[i]);
          const nextCount = shownCount + 1;
          const need = sumW + w + nextCount * GAP + realPlusW;
          if (need > infoW) break;
          sumW += w;
          shownCount = nextCount;
        }
      }
      hiddenCount = tags.length - shownCount;
    }

    // 排布结果没变就不碰 DOM，拖动 resize 高频调用时保持轻量
    const layoutKey = `${shownCount}/${hiddenCount}`;
    if (tagRow._pbLayoutKey === layoutKey) return;
    tagRow._pbLayoutKey = layoutKey;

    tagRow.innerHTML = "";
    for (let i = 0; i < shownCount; i++) {
      tagRow.appendChild(buildTagChip(tags[i]));
    }
    if (hiddenCount > 0) {
      const plusChip = document.createElement("span");
      plusChip.className = "pb-chip pb-chip-more";
      plusChip.textContent = `+${hiddenCount}`;
      plusChip.title = tags.slice(shownCount).join("、");
      tagRow.appendChild(plusChip);
    }
  }

  // 节点宽度变化后，按真实宽度重排卡片标签行（+N 随宽度动态调整）。
  // 窗口化后列表里只有视口附近的卡片，这里天然只处理少量节点
  function relayoutTags() {
    refreshMetrics();
    // 字号/缩略图比例变了会改变固定卡片高度，占位块高度也要跟着重算
    if (measureCardHeight()) updateWindows();
    let sharedW = -1;
    for (const row of els.list.querySelectorAll(".pb-card-tags")) {
      // 折叠分组内的行不可见，等分组展开时再排
      if (!row._pbTags || row.offsetParent === null) continue;
      // 所有卡片等宽，标签行被拉伸铺满 .pb-info，量一次即可复用
      if (sharedW < 0) sharedW = row.clientWidth || measureInfoWidth();
      layoutTagRow(row, row._pbTags, sharedW);
    }
  }

  const hoverPreview = document.createElement("div");
  hoverPreview.className = "pb-hover-preview";
  hoverPreview.hidden = true;
  document.body.appendChild(hoverPreview);

  function positionHoverPreview(event) {
    const pad = 16;
    const rect = hoverPreview.getBoundingClientRect();
    let left = event.clientX + pad;
    let top = event.clientY + pad;
    if (left + rect.width > window.innerWidth - 8) {
      left = event.clientX - rect.width - pad;
    }
    if (top + rect.height > window.innerHeight - 8) {
      top = event.clientY - rect.height - pad;
    }
    hoverPreview.style.left = `${Math.max(8, left)}px`;
    hoverPreview.style.top = `${Math.max(8, top)}px`;
  }

  // 触发当前悬停大图的卡片：卡片被窗口回收后节点直接摘除，
  // 浏览器不会补发 mouseleave，只能靠这个引用判断是否该收起大图
  let hoverCard = null;

  function showHoverPreview(event, src) {
    if (!src) return;
    hoverCard = event?.currentTarget?.closest?.(".pb-card") || null;
    hoverPreview.innerHTML = "";
    const big = document.createElement("img");
    big.src = src;
    big.alt = "缩略图大图";
    hoverPreview.appendChild(big);
    hoverPreview.hidden = false;
    positionHoverPreview(event);
  }

  function hideHoverPreview() {
    hoverCard = null;
    hoverPreview.hidden = true;
  }

  // 悬停中的卡片已离开文档就收起大图，否则卡片被回收后大图会一直挂在屏幕上
  function pruneHoverPreview() {
    if (!hoverPreview.hidden && hoverCard && !hoverCard.isConnected) {
      hideHoverPreview();
    }
  }

  function attachThumbHover(img, src) {
    img.addEventListener("mouseenter", (event) => showHoverPreview(event, src));
    img.addEventListener("mousemove", positionHoverPreview);
    img.addEventListener("mouseleave", hideHoverPreview);
  }

  function favoriteTagName() {
    return state.tags.find((tag) => tag.favorite)?.name || "";
  }

  function applyDefaultCollapse() {
    if (state.collapsedInitialized) return;
    state.collapsedInitialized = true;
    state.collapsedSelectedId = Number(state.selectedId) || 0;

    const selected = state.prompts.find(
      (prompt) => Number(prompt.id) === Number(state.selectedId)
    );
    if (!selected) {
      state.collapsed.clear();
      return;
    }

    const selectedKey = sectionKeyOf(selected);
    const keys = new Set(state.prompts.map((prompt) => sectionKeyOf(prompt)));
    state.collapsed = new Set([...keys].filter((key) => key !== selectedKey));
  }

  function updateSelectionUI() {
    const selected = Number(state.selectedId) || 0;
    // 只算一次选中项所在分组，避免每个分组都全量扫描 prompts（O(G×P) → O(P+G)）
    const selectedPrompt = selected
      ? state.prompts.find((prompt) => Number(prompt.id) === selected)
      : null;
    const selectedKey = selectedPrompt ? sectionKeyOf(selectedPrompt) : "";

    els.list.querySelectorAll(".pb-card").forEach((card) => {
      card.classList.toggle("pb-selected", Number(card.dataset.id) === selected);
    });
    els.list.querySelectorAll(".pb-group").forEach((group) => {
      group.classList.toggle("pb-selected", group.dataset.key === selectedKey);
    });
  }

  function expandSelectedSection() {
    const id = Number(state.selectedId) || 0;
    if (!id) return;
    const prompt = state.prompts.find((item) => Number(item.id) === id);
    if (!prompt) return;
    const key = sectionKeyOf(prompt);
    if (!state.collapsed.has(key)) return;
    const group = [...els.list.querySelectorAll(".pb-group")].find(
      (item) => item.dataset.key === key
    );
    const head = group?.querySelector(".pb-group-head");
    if (head) {
      head.click();
    } else {
      state.collapsed.delete(key);
      ctx.renderList();
    }
  }

  function renderFilterMenu(menu, options, activeValue, onPick) {
    menu.innerHTML = "";
    for (const option of options) {
      const item = document.createElement("div");
      item.className = "pb-filter-item";
      if (option.value === activeValue) item.classList.add("pb-filter-item-active");
      const text = option.text || option.label;
      item.textContent = text;
      item.title = text;
      item.addEventListener("click", () => {
        onPick(option);
        menu.hidden = true;
      });
      menu.appendChild(item);
    }
  }

  function renderGroupFilter() {
    const groupId = Number(state.groupFilter) || 0;
    const selectedGroup = state.groups.find((group) => group.id === groupId);
    // 原分组已被删除/合并时自动回到全部分组
    if (groupId && !selectedGroup) {
      state.groupFilter = 0;
      ctx.loadAll();
      return;
    }

    // 按分类归组，分类顺序跟随后端分类列表，其余分类排在最后
    const groupsByCategory = new Map();
    for (const group of state.groups) {
      if (!groupsByCategory.has(group.category)) {
        groupsByCategory.set(group.category, []);
      }
      groupsByCategory.get(group.category).push(group);
    }
    const categoryOrder = state.categories.map((item) => item.category);
    for (const category of groupsByCategory.keys()) {
      if (!categoryOrder.includes(category)) categoryOrder.push(category);
    }

    const options = [{ value: "all", text: "全部分组" }];
    for (const category of categoryOrder) {
      options.push({ value: `c:${category}`, text: `${category} / 全部` });
      for (const group of groupsByCategory.get(category) || []) {
        options.push({
          value: `g:${group.id}`,
          text: `${category} / ${group.name} (${group.count})`,
        });
      }
    }

    // 仅按分类筛选时，分类已不存在则回到全部
    if (state.category && !categoryOrder.includes(state.category)) {
      state.category = "";
      ctx.loadAll();
      return;
    }

    const current = selectedGroup
      ? `g:${selectedGroup.id}`
      : state.category
        ? `c:${state.category}`
        : "all";
    const active =
      options.find((option) => option.value === current) || options[0];
    els.groupFilterLabel.textContent = active.text;

    renderFilterMenu(els.groupFilterMenu, options, current, (option) => {
      const value = String(option.value);
      if (value.startsWith("c:")) {
        state.category = value.slice(2);
        state.groupFilter = 0;
      } else if (value.startsWith("g:")) {
        const group = state.groups.find(
          (item) => item.id === Number(value.slice(2))
        );
        state.groupFilter = group ? group.id : 0;
        state.category = group ? group.category : "";
      } else {
        state.category = "";
        state.groupFilter = 0;
      }
      ctx.loadAll();
    });
  }

  function renderTagFilter() {
    const selectedName = state.selectedTags[0] || "";
    els.tagLabel.textContent = selectedName
      ? selectedName === favoriteTagName()
        ? "收藏☆"
        : selectedName
      : "全部标签";

    els.tagMenu.innerHTML = "";
    if (!state.tags.length) {
      const empty = document.createElement("div");
      empty.className = "pb-filter-empty";
      empty.textContent = "暂无标签";
      els.tagMenu.appendChild(empty);
      return;
    }

    const favoriteTag = state.tags.find((tag) => tag.favorite);
    const normalTags = state.tags.filter((tag) => !tag.favorite);

    const appendItem = (tag) => {
      const item = document.createElement("div");
      item.className = "pb-filter-item";
      const active = state.selectedTags.includes(tag.name);
      if (active) {
        item.classList.add("pb-filter-item-active");
      }
      const label = tag.favorite ? "收藏☆" : tag.name;
      item.textContent = `${label} (${tag.count})`;
      item.title = item.textContent;
      item.addEventListener("click", (event) => {
        event.stopPropagation();
        state.selectedTags = active ? [] : [tag.name];
        els.tagMenu.hidden = true;
        renderTagFilter();
        ctx.loadAll();
      });
      els.tagMenu.appendChild(item);
    };

    const clear = document.createElement("div");
    clear.className = "pb-filter-item";
    clear.textContent = "全部标签";
    clear.addEventListener("click", () => {
      state.selectedTags = [];
      els.tagMenu.hidden = true;
      renderTagFilter();
      ctx.loadAll();
    });
    els.tagMenu.appendChild(clear);

    if (favoriteTag) {
      appendItem(favoriteTag);
    }

    if (normalTags.length) {
      const separator = document.createElement("div");
      separator.className = "pb-filter-sep";
      els.tagMenu.appendChild(separator);

      for (const tag of normalTags) {
        appendItem(tag);
      }
    }
  }

  function renderSort() {
    const current =
      SORT_OPTIONS.find((option) => option.value === state.sort) ||
      SORT_OPTIONS.find((option) => option.value === DEFAULT_SORT);
    els.sortBtn.title = `排序：${current.label}`;

    renderFilterMenu(els.sortMenu, SORT_OPTIONS, state.sort, (option) => {
      state.sort = option.value;
      window.localStorage.setItem(SORT_KEY, option.value);
      renderSort();
      ctx.loadAll();
    });
  }

  function promptSignature(prompt) {
    return JSON.stringify([
      prompt.title,
      prompt.subtitle,
      prompt.content,
      prompt.negative_content,
      prompt.thumbnail,
      prompt.favorite ? 1 : 0,
      prompt.group_id,
      prompt.category,
      prompt.group_name,
      prompt.tags,
      prompt.variant_count || 1,
      prompt.active_index || 0,
      prompt.variant_subtitles,
    ]);
  }

  function sectionSignature(section) {
    const group = state.groups.find((item) => item.id === section.groupId);
    return [
      section.groupId,
      section.title,
      section.category,
      group?.thumbnail || "",
      section.prompts.map((prompt) => prompt.id).join(","),
    ].join("|");
  }

  function buildInitialBadge(text) {
    const badge = document.createElement("span");
    badge.className = "pb-thumb-initial";
    badge.textContent = text;
    return badge;
  }

  function fillThumb(container, { src, initial, alt }) {
    if (src) {
      const img = document.createElement("img");
      img.src = src;
      img.alt = alt;
      img.loading = "lazy";
      img.addEventListener("error", () => {
        img.remove();
        container.appendChild(buildInitialBadge(initial));
      });
      attachThumbHover(img, src);
      container.appendChild(img);
    } else {
      container.appendChild(buildInitialBadge(initial));
    }
  }

  // 卡片上的子项下拉选择器，直接显示当前子标题；单子项卡片不显示
  function buildVariantSwitch(prompt) {
    const count = prompt.variant_count || 1;
    if (count <= 1) return null;
    const active = prompt.active_index || 0;
    const subtitles = String(prompt.variant_subtitles || "").split("\x01");
    const labelOf = (i) => (subtitles[i] || "").trim() || `子项 ${i + 1}`;

    const wrap = document.createElement("div");
    wrap.className = "pb-variant-select";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pb-variant-select-btn";
    btn.title = "选择子项";

    const label = document.createElement("span");
    label.className = "pb-variant-select-label";
    label.textContent = labelOf(active);

    const arrow = document.createElement("span");
    arrow.className = "pb-filter-arrow";
    arrow.textContent = "▾";
    btn.append(label, arrow);

    const menu = document.createElement("div");
    menu.className = "pb-variant-menu";
    menu.hidden = true;
    let activeItem = null;
    for (let i = 0; i < count; i++) {
      const item = document.createElement("div");
      item.className = "pb-filter-item";
      if (i === active) {
        item.classList.add("pb-filter-item-active");
        activeItem = item;
      }
      item.textContent = labelOf(i);
      item.title = labelOf(i);
      item.addEventListener("click", (event) => {
        event.stopPropagation();
        close();
        if (i !== (prompt.active_index || 0)) activateVariant(prompt.id, i);
      });
      menu.appendChild(item);
    }

    const close = () => {
      menu.hidden = true;
      document.removeEventListener("click", onDocClick, true);
    };
    function onDocClick(event) {
      // 卡片重渲染后 wrap 可能已脱离文档，顺手移除监听防泄漏
      if (!wrap.isConnected || !wrap.contains(event.target)) close();
    }
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (menu.hidden) {
        menu.hidden = false;
        // 按实际行高精确限制为 10 项（菜单上下内边距 8px + 边框 2px）
        const first = menu.firstElementChild;
        if (first) {
          menu.style.maxHeight = `${first.offsetHeight * 10 + 10}px`;
        }
        // 展开时把当前选中项滚动到可视区域中间
        if (activeItem) {
          menu.scrollTop =
            activeItem.offsetTop -
            (menu.clientHeight - activeItem.offsetHeight) / 2;
        }
        document.addEventListener("click", onDocClick, true);
      } else {
        close();
      }
    });

    wrap.append(btn, menu);
    return wrap;
  }

  // 切换激活子项：持久化到库，选中项同步刷新节点输出，并同步编辑/预览选项卡；
  // 同一提示词的请求按顺序串行，避免快速切换时旧响应覆盖新选择
  const activeSyncChain = new Map();

  function activateVariant(promptId, index, source = "card") {
    const id = Number(promptId);
    const prev = activeSyncChain.get(id) || Promise.resolve();
    const task = prev
      .catch(() => {})
      .then(() => syncActiveVariant(id, index, source));
    activeSyncChain.set(id, task);
    return task.finally(() => {
      if (activeSyncChain.get(id) === task) activeSyncChain.delete(id);
    });
  }

  async function syncActiveVariant(promptId, index, source = "card") {
    const prompt = state.prompts.find(
      (item) => Number(item.id) === Number(promptId)
    );
    if (!prompt) return null;
    if (index === (prompt.active_index || 0)) return prompt;
    try {
      const result = await setPromptActive(prompt.id, index);
      const updated = result.prompt;
      if (!updated) return null;
      // 切换子项会重建这张卡片：卡片的占位块、分组高度会瞬时重算，
      // 浏览器可能在这一刻钳制或清零 scrollTop（Vue 重挂载 DOM 也会清零），
      // 表现为"卡片位置突然跳一下"。用户此刻并没有滚动列表，
      // 记下切换前的位置，渲染完若被改动就还原
      const scrollBefore = els.list.scrollTop;
      // 就地更新列表数据（位置不变，保持滚动与展开状态）
      Object.assign(prompt, {
        active_index: updated.active_index,
        subtitle: updated.subtitle,
        content: updated.content,
        negative_content: updated.negative_content,
        thumbnail: updated.thumbnail,
        variant_count: updated.variant_count,
      });
      if (Number(state.selectedId) === Number(prompt.id)) {
        ctx.applySelection(prompt.id, updated.content, updated.negative_content);
      }
      // 编辑/预览界面若正打开该提示词，同步其选项卡选中状态（忽略来源自身，避免异步回写打架）
      if (source !== "editor") {
        ctx.syncEditorVariant?.(prompt.id, updated.active_index);
      }
      if (source !== "preview") {
        ctx.syncPreviewVariant?.(prompt.id, updated.active_index);
      }
      renderList();
      pinListScroll(scrollBefore);
      return updated;
    } catch (error) {
      ctx.setStatus(error.message);
      return null;
    }
  }

  function buildCard(prompt) {
    const card = document.createElement("div");
    card.className = "pb-card";
    card.dataset.id = String(prompt.id);
    // 分帧构建的卡片在 updateSelectionUI 之后才建出来，构建时直接带上选中态
    if (Number(prompt.id) === (Number(state.selectedId) || 0)) {
      card.classList.add("pb-selected");
    }

    const thumb = document.createElement("div");
    thumb.className = "pb-thumb";
    const thumbSrc = resolveThumb(prompt.thumbnail);
    const initial = (prompt.title || prompt.content || "?").slice(0, 1);
    fillThumb(thumb, { src: thumbSrc, initial, alt: prompt.title || "" });

    const info = document.createElement("div");
    info.className = "pb-info";

    const titleRow = document.createElement("div");
    titleRow.className = "pb-card-title-row";

    const title = document.createElement("div");
    title.className = "pb-card-title";
    title.textContent = prompt.title || "(无标题)";
    titleRow.appendChild(title);

    const variantSwitch = buildVariantSwitch(prompt);
    if (variantSwitch) titleRow.appendChild(variantSwitch);

    const favorite = Boolean(prompt.favorite);
    const favBtn = document.createElement("button");
    favBtn.type = "button";
    favBtn.className = `pb-fav-btn${favorite ? " pb-fav-active" : ""}`;
    favBtn.title = favorite ? "取消收藏" : "收藏";
    favBtn.textContent = favorite ? "★" : "☆";
    favBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      const next = !prompt.favorite;
      try {
        await setPromptFavorite(prompt.id, next);
      } catch (error) {
        ctx.setStatus(`收藏失败：${error.message}`);
        return;
      }
      prompt.favorite = next;
      const favName = favoriteTagName();
      if (favName && state.selectedTags.includes(favName)) {
        await ctx.loadAll();
        return;
      }
      const favTag = state.tags.find((tag) => tag.favorite);
      if (favTag) {
        favTag.count = Math.max(
          0,
          (Number(favTag.count) || 0) + (next ? 1 : -1)
        );
        renderTagFilter();
      }
      favBtn.textContent = next ? "★" : "☆";
      favBtn.classList.toggle("pb-fav-active", next);
      favBtn.title = next ? "取消收藏" : "收藏";
    });
    titleRow.appendChild(favBtn);

    const content = document.createElement("div");
    content.className = "pb-card-content";
    content.textContent = prompt.content || "";

    info.append(content);

    const negativeContent = String(prompt.negative_content || "").trim();
    if (negativeContent) {
      card.classList.add("pb-has-negative");
      const negative = document.createElement("div");
      negative.className = "pb-card-negative";
      negative.textContent = `负向：${negativeContent}`;
      info.appendChild(negative);
    }

    const tags = prompt.tags || [];
    if (tags.length) {
      const tagRow = document.createElement("div");
      tagRow.className = "pb-card-tags";
      // 存下完整标签，节点宽度变化时由 relayoutTags 按新宽度重排
      tagRow._pbTags = tags.slice();
      layoutTagRow(tagRow, tagRow._pbTags, getInfoWidth());
      info.appendChild(tagRow);
    }

    card.addEventListener("click", () =>
      ctx.applySelection(prompt.id, prompt.content, prompt.negative_content)
    );

    const actions = document.createElement("div");
    actions.className = "pb-card-actions";
    actions.append(
      makeButton("预览", "", () => ctx.openPreview(prompt)),
      makeButton("编辑", "", () => ctx.openEditor(prompt)),
      makeButton("删除", "pb-danger", () => ctx.removePrompt(prompt))
    );

    card.append(titleRow, thumb, info, actions);
    card.dataset.signature = promptSignature(prompt);
    return card;
  }

  function buildSection(section) {
    const wrap = document.createElement("div");
    wrap.className = "pb-group";
    wrap.dataset.key = section.key;
    wrap._pbSection = section;

    const head = document.createElement("div");
    head.className = "pb-group-head";

    const arrow = document.createElement("span");
    arrow.className = "pb-group-arrow";
    arrow.classList.toggle("pb-collapsed", state.collapsed.has(section.key));
    arrow.innerHTML =
      '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.6 1.8 L7.4 5 L2.6 8.2 Z" /></svg>';

    const groupThumb = document.createElement("span");
    groupThumb.className = "pb-group-thumb";
    const group = state.groups.find((item) => item.id === section.groupId);
    const groupThumbSrc = resolveThumb(group?.thumbnail);
    const groupInitial = (section.title || "组").slice(0, 1);
    fillThumb(groupThumb, {
      src: groupThumbSrc,
      initial: groupInitial,
      alt: section.title,
    });

    const name = document.createElement("span");
    name.className = "pb-group-name";
    name.textContent = section.title;

    const category = document.createElement("span");
    category.className = "pb-group-cat";
    category.textContent = section.category;

    const count = document.createElement("span");
    count.className = "pb-group-count";
    count.textContent = String(section.prompts.length);

    head.append(arrow, groupThumb, name, category, count);

    if (section.groupId) {
      const groupActions = document.createElement("div");
      groupActions.className = "pb-group-actions";
      groupActions.append(
        makeButton("编辑", "", () => ctx.openGroupEditor(section)),
        makeButton("删除", "pb-danger", () => ctx.removeGroup(section))
      );
      head.appendChild(groupActions);
    }

    const body = document.createElement("div");
    body.className = "pb-group-body";
    body.hidden = state.collapsed.has(section.key);

    // 窗口化：上下占位块撑起本分组的滚动高度，只有视口附近的卡片进 DOM。
    // 1500+ 条卡片全量入 DOM 时，改一次节点宽度都要重排上千个文本节点
    const spaceTop = document.createElement("div");
    spaceTop.className = "pb-vspace";
    const spaceBottom = document.createElement("div");
    spaceBottom.className = "pb-vspace";
    body.append(spaceTop, spaceBottom);

    wrap._pbBody = body;
    wrap._pbSpaceTop = spaceTop;
    wrap._pbSpaceBottom = spaceBottom;
    // 当前窗口内的卡片（顺序与数据一致）与窗口范围，供增量同步使用
    wrap._pbCards = [];
    wrap._pbWin = null;

    head.addEventListener("click", () => {
      const collapsed = state.collapsed.has(section.key);
      arrow.classList.toggle("pb-collapsed", !collapsed);
      if (collapsed) {
        state.collapsed.delete(section.key);
        body.hidden = false;
        // 展开会把后面所有分组整体下移，它们的窗口位置全变了，
        // 只重算本分组会让其它分组停在旧窗口（占位块高度与卡片错位），所以整片重算
        updateWindows();
        // 折叠期间节点宽度可能已变化，新卡片按真实宽度排一次标签
        relayoutTags();
        return;
      }
      state.collapsed.add(section.key);
      body.hidden = true;
      // 折叠的分组不保留卡片节点，展开时按视口重建
      clearWindow(wrap);
      // 折叠会把后面所有分组整体上移，同样需要整片重算窗口
      updateWindows();
    });

    wrap.append(head, body);
    return wrap;
  }

  // 占位块高度写入：值没变就不碰样式，滚动时避免无意义的重算
  function setSpaceHeight(el, height) {
    const value = Math.max(0, Math.round(height));
    if (el._pbSpaceH === value) return;
    el._pbSpaceH = value;
    el.style.height = `${value}px`;
  }

  // 清空窗口内的卡片（折叠分组用），占位块同时归零
  function clearWindow(wrap) {
    for (const card of wrap._pbCards || []) card.remove();
    wrap._pbCards = [];
    wrap._pbWin = null;
    setSpaceHeight(wrap._pbSpaceTop, 0);
    setSpaceHeight(wrap._pbSpaceBottom, 0);
    pruneHoverPreview();
  }

  // 按滚动位置算出分组的窗口范围：视口上下各多留一屏，滚动时只增删边缘卡片
  function computeWindow(wrap, scrollTop, viewH, listTop, step) {
    const len = wrap._pbSection?.prompts.length || 0;
    const body = wrap._pbBody;
    // offsetTop 是布局坐标，不受 scrollTop 影响，且分组高度恒定（len*step），
    // 所以每帧读一次分组级几何即可，不必碰任何卡片
    const top = body.offsetTop - listTop;
    const height = len * step;
    const margin = viewH;
    if (
      !len ||
      top >= scrollTop + viewH + margin ||
      top + height <= scrollTop - margin
    ) {
      // 与本屏不相交的分组不保留卡片，避免滚完一圈后 DOM 又变回全量
      return { start: 0, end: 0, len };
    }
    let start = Math.floor((scrollTop - margin - top) / step);
    let end = Math.ceil((scrollTop + viewH + margin - top) / step);
    start = Math.max(0, Math.min(len, start));
    end = Math.max(start, Math.min(len, end));
    return { start, end, len };
  }

  // 让窗口与数据一致：窗口外的旧卡片移除，窗口内内容变了的卡片替换，
  // 其余卡片原地复用（窗口不变且数据签名不变时一次 DOM 写都不做）
  function syncWindowCards(wrap, section, start, end) {
    const prompts = section?.prompts || [];
    const oldCards = wrap._pbCards || [];
    const existing = new Map();
    for (const card of oldCards) existing.set(Number(card.dataset.id), card);

    const cards = [];
    let rebuilt = false;
    for (let i = start; i < end; i++) {
      const prompt = prompts[i];
      if (!prompt) continue;
      const id = Number(prompt.id);
      const signature = promptSignature(prompt);
      const card = existing.get(id);
      existing.delete(id);
      if (card && card.dataset.signature === signature) {
        cards.push(card);
        continue;
      }
      // 内容/激活子项变化：原位替换旧节点，避免先摘后插期间
      // 分组高度瞬时变矮、浏览器把贴底的 scrollTop 钳制上去
      const next = buildCard(prompt);
      if (card) card.replaceWith(next);
      cards.push(next);
      rebuilt = true;
    }
    const stale = [...existing.values()];
    for (const card of stale) card.remove();
    // 刚摘掉的卡片可能正被鼠标悬停（滚动翻出视口时鼠标还停在原位），
    // 节点没了就不会有 mouseleave，这里主动收起残留的大图
    if (stale.length || rebuilt) pruneHoverPreview();

    const unchanged =
      !rebuilt &&
      !stale.length &&
      cards.length === oldCards.length &&
      cards.every((card, index) => card === oldCards[index]);
    wrap._pbCards = cards;
    if (unchanged) return;

    // 按目标顺序就地插入（游标法只移动真正需要移动的卡片）
    let cursor = wrap._pbSpaceTop.nextSibling;
    for (const card of cards) {
      if (card === cursor) {
        cursor = cursor.nextSibling;
        continue;
      }
      wrap._pbBody.insertBefore(card, cursor);
    }
  }

  function applyWindow(wrap, win) {
    const step = cardStep();
    setSpaceHeight(wrap._pbSpaceTop, win.start * step);
    setSpaceHeight(wrap._pbSpaceBottom, (win.len - win.end) * step);
    syncWindowCards(wrap, wrap._pbSection, win.start, win.end);
    wrap._pbWin = win;
  }

  // 把列表固定在指定滚动位置：卡片重建期间浏览器可能钳制 scrollTop，
  // Vue 重挂载 DOM 还会把它清零，两种都会让用户看到"位置跳一下"。
  // 同帧校验一次，下一帧再复核一次（清零通常发生在渲染提交之后）
  function pinListScroll(top) {
    const restore = () => {
      if (Math.abs(els.list.scrollTop - top) < 1) return false;
      els.list.scrollTop = top;
      updateWindows();
      return true;
    };
    if (restore()) return;
    window.requestAnimationFrame(restore);
  }

  // 列表滚动/数据变化后重算所有展开分组的窗口。分组只有几十个，
  // 但卡片可能上千：先一次性做完所有几何读取，再统一写 DOM，避免读写交错抖动
  function updateWindows() {
    const viewH = els.list.clientHeight;
    if (!viewH) return;
    const step = cardStep();
    const scrollTop = els.list.scrollTop;
    const listTop = els.list.offsetTop;

    // 读阶段：只读分组级几何
    const jobs = [];
    for (const entry of sectionCache.values()) {
      const wrap = entry.el;
      const body = wrap._pbBody;
      if (!body || body.hidden || !body.isConnected) continue;
      jobs.push([wrap, computeWindow(wrap, scrollTop, viewH, listTop, step)]);
    }
    if (!jobs.length) return;

    // 写阶段：先量一次信息区宽度供本轮新建卡片复用，再逐个分组落地
    _infoW = measureInfoWidth();
    _infoWActive = true;
    try {
      for (const [wrap, win] of jobs) applyWindow(wrap, win);
    } finally {
      _infoWActive = false;
    }
  }

  // 把指定提示词所在的窗口撑开并把它滚到视口中部。首次载入定位选中项时，
  // 目标卡片往往在窗口外（窗口只覆盖视口附近），拿不到节点就没法居中滚动，
  // 这里先用「分组位置 + 索引 × 步长」反推滚动位置，再按新位置算窗口
  function revealPrompt(promptId) {
    const id = Number(promptId) || 0;
    if (!id || !els.list.clientHeight) return false;
    const prompt = state.prompts.find((item) => Number(item.id) === id);
    if (!prompt) return false;
    const entry = sectionCache.get(sectionKeyOf(prompt));
    const body = entry?.el._pbBody;
    if (!body || body.hidden) return false;
    const prompts = entry.el._pbSection?.prompts || [];
    const index = prompts.findIndex((item) => Number(item.id) === id);
    if (index < 0) return false;

    const target = body.offsetTop - els.list.offsetTop + index * cardStep();
    els.list.scrollTop = Math.max(
      0,
      target - (els.list.clientHeight - cardHeight()) / 2
    );
    updateWindows();
    return Boolean(body.querySelector(`.pb-card[data-id="${id}"]`));
  }

  function updateSectionEntry(el, section) {
    const count = el.querySelector(".pb-group-count");
    if (count) count.textContent = String(section.prompts.length);

    // 数据变化只同步当前窗口内的卡片；窗口外的卡片下次进入视口时
    // 由 syncWindowCards 按最新数据重建，不做全量重排
    const win = el._pbWin;
    if (!win || !el._pbBody || el._pbBody.hidden) return;
    const end = Math.min(win.end, section.prompts.length);
    syncWindowCards(el, section, Math.min(win.start, end), end);
  }

  function renderList() {
    if (!state.prompts.length) {
      sectionCache.clear();
      els.list.innerHTML = "";
      const empty = document.createElement("div");
      empty.className = "pb-empty";
      empty.textContent =
        state.keyword || state.category || state.selectedTags.length
          ? "没有匹配的提示词"
          : "还没有提示词，点击右上角「+ 新增」开始保存";
      els.list.appendChild(empty);
      return;
    }

    const sections = new Map();
    for (const prompt of state.prompts) {
      const key = sectionKeyOf(prompt);
      let section = sections.get(key);
      if (!section) {
        section = {
          key,
          groupId: prompt.group_id || 0,
          title: prompt.group_name || "未分组",
          category: prompt.category || DEFAULT_CATEGORY,
          prompts: [],
        };
        sections.set(key, section);
      }
      section.prompts.push(prompt);
    }

    const ordered = [...sections.values()];
    ordered.sort((a, b) => (a.groupId ? 0 : 1) - (b.groupId ? 0 : 1));

    const empty = els.list.querySelector(".pb-empty");
    if (empty) empty.remove();

    // 一次渲染只读一次 computed style，供本轮所有 buildCard 复用；
    // 卡片固定高度也在这里按需实测（字号/缩略图比例没变时直接命中缓存）
    refreshMetrics();
    measureCardHeight();

    const keys = new Set(ordered.map((section) => section.key));
    for (const [key, entry] of sectionCache) {
      if (!keys.has(key)) {
        entry.el.remove();
        sectionCache.delete(key);
      }
    }

    for (const section of ordered) {
      const signature = sectionSignature(section);
      const entry = sectionCache.get(section.key);
      if (entry && entry.signature === signature) {
        entry.el._pbSection = section;
        // 复用路径不会重建分组，折叠状态只在 buildSection/点击时写入 DOM，
        // state.collapsed 变化后（如 onConfigure 晚回填重新折叠）两者会脱节，
        // 这里按 state 校正；展开后的窗口统一交给本轮末尾的 updateWindows 填充
        const body = entry.el._pbBody;
        const shouldCollapse = state.collapsed.has(section.key);
        if (body && body.hidden !== shouldCollapse) {
          body.hidden = shouldCollapse;
          entry.el
            .querySelector(".pb-group-arrow")
            ?.classList.toggle("pb-collapsed", shouldCollapse);
          if (shouldCollapse) clearWindow(entry.el);
        }
        updateSectionEntry(entry.el, section);
        els.list.appendChild(entry.el);
        continue;
      }

      const el = buildSection(section);
      if (entry) {
        // 新建出来的分组是「空窗口」：上下占位块都是 0、也没有卡片，
        // 直接替换会让这一组的真实高度瞬间塌到 0，列表 scrollHeight 骤减，
        // 浏览器会把 scrollTop 钳制到新上限——这就是删卡片/改数据后
        // 列表位置突然跳到别处的原因。先把整组高度放进下占位块再替换，
        // 总高度保持不变，随后 updateWindows 再按窗口细化
        setSpaceHeight(el._pbSpaceBottom, section.prompts.length * cardStep());
        entry.el.replaceWith(el);
      }
      sectionCache.set(section.key, { el, signature });
      els.list.appendChild(el);
    }

    // 分组挂载完成后才知道真实位置和列表可视高度，这时算窗口才准确
    updateWindows();
    updateSelectionUI();
    // 列表为空时构建的卡片用的是估算宽度，渲染完成后用实测宽度统一校正
    relayoutTags();
  }

  return {
    hoverPreview,
    attachThumbHover,
    hideHoverPreview,
    applyDefaultCollapse,
    expandSelectedSection,
    updateSelectionUI,
    renderGroupFilter,
    renderTagFilter,
    renderSort,
    renderList,
    relayoutTags,
    updateWindows,
    revealPrompt,
    activateVariant,
  };
}
