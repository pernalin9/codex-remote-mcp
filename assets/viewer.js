const rawJson = document.getElementById("view-data")?.textContent || "{}";
const viewData = JSON.parse(rawJson);
const items = Array.isArray(viewData.items) ? viewData.items : [];

const studioRoot = document.getElementById("studio-root");
const leftBar = document.getElementById("toolbar-left");
const centerBar = document.getElementById("toolbar-center");
const rightBar = document.getElementById("toolbar-right");
const thumbRail = document.getElementById("thumb-rail");
const stageEl = document.getElementById("view-stage");

const urlParams = new URLSearchParams(window.location.search);
const isEmbedded = window.self !== window.top || urlParams.get("embed") === "1";

let viewMode = urlParams.get("mode") === "grid" && items.length > 1
  ? "grid"
  : urlParams.get("mode") === "compare" && items.filter(it => it.exists && it.kind === "image").length >= 2
    ? "compare"
    : "stage"; // stage | grid | compare
let activeIndex = 0;
let theme = urlParams.get("theme") === "dark" ? "dark" : "light";
let checkerboard = false;
let captionDismissed = false;

let imgZoom = 1;
let imgPanX = 0;
let imgPanY = 0;
let imgNatural = null;

let compareStyle = "slider"; // slider | side
let compareA = 0;
let compareB = 1;
let openPicker = null; // null | "A" | "B"
let dlMenuOpen = false;

let pdfScale = 1.25;
let pdfCurrentPage = 1;
let pdfTotalPages = 0;
let pdfObserver = null;
let pdfModulePromise = null;

const ICON_PATHS = {
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  columns: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 3v18"/>',
  zoomIn: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6"/><path d="M8 11h6"/>',
  zoomOut: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/><path d="M8 11h6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  checker: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  fileText: '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
  film: '<rect x="2" y="2" width="20" height="20" rx="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  table: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M9 3v18"/>',
  archive: '<rect x="2" y="4" width="20" height="5" rx="2"/><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9"/><path d="M10 13h4"/>',
  alert: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  chevronsLR: '<path d="m9 7-5 5 5 5"/><path d="m15 7 5 5-5 5"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  swap: '<path d="m16 3 4 4-4 4"/><path d="M20 7H4"/><path d="m8 21-4-4 4-4"/><path d="M4 17h16"/>'
};

function icon(name, size = 15) {
  const span = document.createElement("span");
  span.style.display = "inline-flex";
  span.style.alignItems = "center";
  span.style.justifyContent = "center";
  span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ICON_PATHS.fileText}</svg>`;
  return span.firstElementChild;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c === undefined || c === null) continue;
    node.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

function basename(p) {
  const idx = p.lastIndexOf("/");
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function shortName(name, max = 20) {
  if (name.length <= max) return name;
  const dot = name.lastIndexOf(".");
  if (dot > 0 && name.length - dot <= 6) {
    const ext = name.slice(dot);
    return name.slice(0, Math.max(4, max - ext.length - 1)) + "…" + ext;
  }
  return name.slice(0, max - 1) + "…";
}

let toastTimer = null;
function showToast(msg) {
  let node = document.querySelector(".studio-toast");
  if (!node) {
    node = el("div", { class: "studio-toast" });
    document.body.append(node);
  }
  node.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node?.remove(); }, 2600);
}

async function triggerDownload(url, filename, sizeBytes = 0) {
  showToast(`正在下载 ${shortName(filename, 26)}…`);
  if (!sizeBytes || sizeBytes <= 50 * 1024 * 1024) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error("download_failed");
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = filename;
      a.style.display = "none";
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 60_000);
      return;
    } catch { /* fallback below */ }
  }
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
}

function formatBytes(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + " MB";
  return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

function formatTime(ms) {
  if (!ms) return "";
  try { return new Date(ms).toLocaleString(); } catch { return ""; }
}

function kindIconName(kind) {
  if (kind === "image") return "image";
  if (kind === "video") return "film";
  if (kind === "audio") return "music";
  if (kind === "csv") return "table";
  if (kind === "binary") return "archive";
  return "fileText";
}

function validImages() {
  return items.map((item, idx) => ({ item, idx })).filter(x => x.item.exists && x.item.kind === "image");
}

function syncSafeBottom() {
  studioRoot.classList.toggle("embedded", isEmbedded && !document.fullscreenElement);
}

function syncTheme() {
  document.documentElement.setAttribute("data-theme", theme);
}

function resetImageTransform() {
  imgZoom = 1;
  imgPanX = 0;
  imgPanY = 0;
  imgNatural = null;
}

function applyImageTransform() {
  const stage = stageEl.querySelector(".img-stage");
  const img = stage?.querySelector("img");
  if (!img || !stage) return;
  if (imgZoom <= 1) { imgPanX = 0; imgPanY = 0; }
  stage.classList.toggle("pannable", imgZoom > 1);
  img.style.transform = `translate(${imgPanX}px, ${imgPanY}px) scale(${imgZoom})`;
  const label = stageEl.querySelector(".dock-btn.label");
  if (label) label.textContent = imgZoom === 1 ? "适应" : Math.round(imgZoom * 100) + "%";
}

function selectItem(idx) {
  activeIndex = (idx + items.length) % items.length;
  captionDismissed = false;
  resetImageTransform();
  render();
}

function renderToolbar() {
  leftBar.innerHTML = "";
  centerBar.innerHTML = "";
  rightBar.innerHTML = "";

  const imgs = validImages();
  const item = items[activeIndex];

  if (items.length > 1) {
    const seg = el("div", { class: "seg-group" },
      el("button", {
        type: "button",
        class: "seg-btn" + (viewMode === "stage" ? " active" : ""),
        onclick: () => { viewMode = "stage"; render(); }
      }, icon("image", 14), "精览"),
      el("button", {
        type: "button",
        class: "seg-btn" + (viewMode === "grid" ? " active" : ""),
        onclick: () => { viewMode = "grid"; render(); }
      }, icon("grid", 14), "画廊", el("span", { class: "seg-count", text: String(items.length) }))
    );
    if (imgs.length >= 2) {
      seg.append(el("button", {
        type: "button",
        class: "seg-btn" + (viewMode === "compare" ? " active" : ""),
        onclick: () => {
          viewMode = "compare";
          if (compareA >= imgs.length) compareA = 0;
          if (compareB >= imgs.length || compareB === compareA) compareB = (compareA + 1) % imgs.length;
          render();
        }
      }, icon("columns", 14), "对比"));
    }
    leftBar.append(seg);
  } else if (viewData.title || item) {
    leftBar.append(el("span", { class: "file-name", text: viewData.title || basename(item.path) }));
  }

  if (viewMode === "stage" && item) {
    const dimParts = [];
    if (imgNatural) dimParts.push(`${imgNatural.w}×${imgNatural.h}`);
    if (item.exists && typeof item.size_bytes === "number") dimParts.push(formatBytes(item.size_bytes));
    const pill = el("div", { class: "file-meta-pill" });
    if (items.length > 1) {
      pill.append(el("span", { class: "file-index", text: `${String(activeIndex + 1).padStart(2, "0")} / ${String(items.length).padStart(2, "0")}` }));
    }
    pill.append(el("span", { class: "file-name", title: item.path, text: basename(item.path) }));
    if (dimParts.length) pill.append(el("span", { class: "file-dim", text: dimParts.join(" · ") }));
    centerBar.append(pill);
  } else if (viewMode === "grid") {
    centerBar.append(el("span", { class: "file-dim", text: viewData.title ? `${viewData.title} · 共 ${items.length} 项` : `共 ${items.length} 项文件` }));
  } else if (viewMode === "compare") {
    centerBar.append(el("span", { class: "file-dim", text: "双图对比 · 拖动分割线查看差异" }));
  }

  const hasStageDock = viewMode === "stage" && item && item.exists && (item.kind === "image" || item.kind === "pdf");
  if (!hasStageDock) {
    rightBar.append(
      el("button", {
        type: "button",
        class: "icon-btn",
        title: theme === "light" ? "切换深色背景" : "切换浅色背景",
        onclick: () => { theme = theme === "light" ? "dark" : "light"; syncTheme(); renderToolbar(); }
      }, icon(theme === "light" ? "moon" : "sun", 15))
    );
  }

  if (isEmbedded && viewData.view_url) {
    rightBar.append(el("a", {
      class: "action-btn",
      href: viewData.view_url,
      target: "_blank",
      rel: "noopener noreferrer",
      title: "在独立浏览器标签页全屏打开"
    }, icon("external", 14), "独立窗口"));
  }

  const zipName = (viewData.title || viewData.view_id || "files").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60) + ".zip";
  const validCount = items.filter(it => it.exists).length;

  if (viewMode === "grid" && viewData.zip_url) {
    rightBar.append(el("button", {
      type: "button",
      class: "action-btn primary",
      onclick: () => void triggerDownload(viewData.zip_url, zipName)
    }, icon("archive", 14), `打包下载 (${validCount})`));
  }

  if (viewMode === "stage" && item && item.exists && item.download_url) {
    const split = el("div", { class: "split-dl" },
      el("button", {
        type: "button",
        class: "split-dl-main",
        onclick: () => { dlMenuOpen = false; void triggerDownload(item.download_url, basename(item.path), item.size_bytes); }
      }, icon("download", 14), "下载")
    );
    const wrap = el("div", { class: "split-dl-wrap" }, split);
    if (viewData.zip_url) {
      split.append(el("button", {
        type: "button",
        class: "split-dl-caret",
        title: "更多下载选项",
        onclick: e => { e.stopPropagation(); dlMenuOpen = !dlMenuOpen; openPicker = null; renderToolbar(); }
      }, icon("chevronDown", 13)));
      if (dlMenuOpen) {
        wrap.append(el("div", { class: "dl-menu", onclick: e => e.stopPropagation() },
          el("button", {
            type: "button",
            class: "dl-menu-item",
            onclick: () => { dlMenuOpen = false; renderToolbar(); void triggerDownload(item.download_url, basename(item.path), item.size_bytes); }
          }, icon("download", 15), el("span", {}, "下载当前文件", el("span", { class: "dl-menu-sub", text: `${shortName(basename(item.path), 22)} · ${formatBytes(item.size_bytes)}` }))),
          el("button", {
            type: "button",
            class: "dl-menu-item",
            onclick: () => { dlMenuOpen = false; renderToolbar(); void triggerDownload(viewData.zip_url, zipName); }
          }, icon("archive", 15), el("span", {}, `全部打包下载 (${validCount})`, el("span", { class: "dl-menu-sub", text: "合并为一个 ZIP 文件" })))
        ));
      }
    }
    rightBar.append(wrap);
  }
}

function renderRail() {
  const show = viewMode === "stage" && items.length > 1;
  thumbRail.hidden = !show;
  if (!show) return;
  thumbRail.innerHTML = "";
  items.forEach((item, idx) => {
    const btn = el("button", {
      type: "button",
      class: "thumb-item" + (idx === activeIndex ? " active" : "") + (item.exists ? "" : " missing"),
      title: item.caption ? `${basename(item.path)} — ${item.caption}` : item.path,
      onclick: () => selectItem(idx)
    });
    if (item.exists && item.kind === "image") {
      btn.append(el("img", { src: item.raw_url, alt: basename(item.path), loading: "lazy" }));
    } else if (!item.exists) {
      btn.append(icon("alert", 18), el("span", { class: "thumb-ext", text: "缺失" }));
    } else {
      const ext = (item.path.split(".").pop() || "FILE").toUpperCase().slice(0, 4);
      btn.append(icon(kindIconName(item.kind), 18), el("span", { class: "thumb-ext", text: ext }));
    }
    btn.append(el("span", { class: "thumb-num", text: String(idx + 1) }));
    thumbRail.append(btn);
  });
}

function renderStageDock(item) {
  if (!item || !item.exists) return;
  if (item.kind === "image") {
    stageEl.append(el("div", { class: "stage-dock", title: "Ctrl + 滚轮缩放，双击切换 200%" },
      el("button", { type: "button", class: "dock-btn", title: "缩小 (-)", onclick: () => { imgZoom = Math.max(0.25, +(imgZoom / 1.25).toFixed(2)); applyImageTransform(); } }, icon("zoomOut", 14)),
      el("button", { type: "button", class: "dock-btn label", title: "重置适应 (0)", text: imgZoom === 1 ? "适应" : Math.round(imgZoom * 100) + "%", onclick: () => { imgZoom = 1; imgPanX = 0; imgPanY = 0; applyImageTransform(); } }),
      el("button", { type: "button", class: "dock-btn", title: "放大 (+)", onclick: () => { imgZoom = Math.min(8, +(imgZoom * 1.25).toFixed(2)); applyImageTransform(); } }, icon("zoomIn", 14)),
      el("span", { class: "dock-sep" }),
      el("button", {
        type: "button",
        class: "dock-btn" + (checkerboard ? " active" : ""),
        title: "透明棋盘格背景",
        onclick: () => { checkerboard = !checkerboard; stageEl.classList.toggle("checkerboard", checkerboard); render(); }
      }, icon("checker", 14)),
      el("button", {
        type: "button",
        class: "dock-btn",
        title: theme === "light" ? "切换深色画布" : "切换浅色画布",
        onclick: () => { theme = theme === "light" ? "dark" : "light"; syncTheme(); render(); }
      }, icon(theme === "light" ? "moon" : "sun", 14))
    ));
  } else if (item.kind === "pdf") {
    stageEl.append(el("div", { class: "stage-dock" },
      el("button", { type: "button", class: "dock-btn", title: "缩小", onclick: () => { pdfScale = Math.max(0.6, +(pdfScale - 0.2).toFixed(2)); render(); } }, icon("zoomOut", 14)),
      el("button", { type: "button", class: "dock-btn label", text: pdfTotalPages ? `${pdfCurrentPage}/${pdfTotalPages}` : Math.round(pdfScale * 100) + "%", onclick: () => { pdfScale = 1.25; render(); } }),
      el("button", { type: "button", class: "dock-btn", title: "放大", onclick: () => { pdfScale = Math.min(3, +(pdfScale + 0.2).toFixed(2)); render(); } }, icon("zoomIn", 14)),
      el("span", { class: "dock-sep" }),
      el("button", {
        type: "button",
        class: "dock-btn",
        title: theme === "light" ? "切换深色画布" : "切换浅色画布",
        onclick: () => { theme = theme === "light" ? "dark" : "light"; syncTheme(); render(); }
      }, icon(theme === "light" ? "moon" : "sun", 14))
    ));
  }
}

function renderStageOverlays(item) {
  if (items.length > 1) {
    stageEl.append(
      el("button", { type: "button", class: "nav-arrow prev", title: "上一项 (←)", onclick: () => selectItem(activeIndex - 1) }, icon("chevronLeft", 18)),
      el("button", { type: "button", class: "nav-arrow next", title: "下一项 (→)", onclick: () => selectItem(activeIndex + 1) }, icon("chevronRight", 18))
    );
  }
  if (item && item.caption && !captionDismissed && item.exists && item.kind !== "office" && item.kind !== "binary") {
    stageEl.append(el("div", { class: "stage-caption" },
      el("span", { text: item.caption }),
      el("button", { type: "button", class: "stage-caption-close", title: "收起说明", onclick: () => { captionDismissed = true; render(); } }, icon("close", 13))
    ));
  }
  renderStageDock(item);
}

function renderImage(item) {
  const img = el("img", { src: item.raw_url, alt: item.path });
  img.addEventListener("load", () => {
    if (img.naturalWidth && img.naturalHeight) {
      imgNatural = { w: img.naturalWidth, h: img.naturalHeight };
      renderToolbar();
    }
  });
  const wrap = el("div", { class: "img-stage" + (item.caption && !captionDismissed ? " with-caption" : "") }, img);
  wrap.addEventListener("wheel", e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const clamped = Math.max(-60, Math.min(60, e.deltaY));
    imgZoom = Math.min(8, Math.max(0.25, +(imgZoom * Math.exp(-clamped * 0.004)).toFixed(3)));
    applyImageTransform();
  }, { passive: false });
  wrap.addEventListener("dblclick", () => {
    imgZoom = imgZoom === 1 ? 2 : 1;
    imgPanX = 0;
    imgPanY = 0;
    applyImageTransform();
  });
  let dragStart = null;
  wrap.addEventListener("pointerdown", e => {
    if (imgZoom <= 1) return;
    dragStart = { x: e.clientX - imgPanX, y: e.clientY - imgPanY };
    wrap.classList.add("dragging");
    wrap.setPointerCapture(e.pointerId);
  });
  wrap.addEventListener("pointermove", e => {
    if (!dragStart) return;
    imgPanX = e.clientX - dragStart.x;
    imgPanY = e.clientY - dragStart.y;
    applyImageTransform();
  });
  const endDrag = () => { dragStart = null; wrap.classList.remove("dragging"); };
  wrap.addEventListener("pointerup", endDrag);
  wrap.addEventListener("pointercancel", endDrag);
  stageEl.append(wrap);
  applyImageTransform();
}

function renderGallery() {
  const scroll = el("div", { class: "gallery-scroll" });
  const grid = el("div", { class: "gallery-grid" });
  items.forEach((item, idx) => {
    const thumb = el("div", { class: "gallery-thumb" });
    if (item.exists && item.kind === "image") {
      thumb.append(el("img", { src: item.raw_url, alt: basename(item.path), loading: "lazy" }));
    } else if (!item.exists) {
      thumb.append(el("div", { class: "info-icon missing" }, icon("alert", 24)));
    } else {
      thumb.append(el("div", { class: "info-icon" }, icon(kindIconName(item.kind), 24)));
    }
    const headRight = el("div", { style: "display:inline-flex;align-items:center;gap:4px;flex:0 0 auto" },
      el("span", { class: "gallery-size", text: item.exists ? formatBytes(item.size_bytes) : "已缺失" })
    );
    if (item.exists && item.download_url) {
      headRight.append(el("button", {
        type: "button",
        class: "gallery-dl",
        title: "下载此文件",
        onclick: e => { e.stopPropagation(); void triggerDownload(item.download_url, basename(item.path), item.size_bytes); }
      }, icon("download", 13)));
    }
    const body = el("div", { class: "gallery-body" },
      el("div", { class: "gallery-head" },
        el("span", { class: "gallery-name", title: item.path, text: `${idx + 1}. ${basename(item.path)}` }),
        headRight
      )
    );
    if (item.caption) body.append(el("div", { class: "gallery-caption", title: item.caption, text: item.caption }));
    const card = el("div", {
      class: "gallery-card" + (idx === activeIndex ? " active" : ""),
      onclick: () => { viewMode = "stage"; selectItem(idx); }
    }, thumb, body);
    grid.append(card);
  });
  scroll.append(grid);
  stageEl.append(scroll);
}

function renderCompare() {
  const imgs = validImages();
  if (imgs.length < 2) { viewMode = "stage"; render(); return; }
  const leftObj = imgs[compareA] || imgs[0];
  const rightObj = imgs[compareB] || imgs[1];

  const studio = el("div", { class: "compare-studio" });
  const bar = el("div", { class: "compare-bar" });
  if (imgs.length > 2) {
    const makePicker = (side, selectedIdx, onPick) => {
      const current = imgs[selectedIdx] || imgs[0];
      const isOpen = openPicker === side;
      const btn = el("button", {
        type: "button",
        class: "picker-btn" + (isOpen ? " open" : ""),
        title: `${side} 侧：${current.item.path}`,
        onclick: e => { e.stopPropagation(); openPicker = isOpen ? null : side; dlMenuOpen = false; render(); }
      },
        el("img", { class: "picker-mini", src: current.item.raw_url, alt: "" }),
        el("span", { text: `${side} · 图 ${current.idx + 1}` }),
        icon("chevronDown", 13)
      );
      const wrap = el("div", { class: "picker-wrap" }, btn);
      if (isOpen) {
        const grid = el("div", { class: "picker-grid" });
        imgs.forEach((entry, i) => {
          grid.append(el("button", {
            type: "button",
            class: "picker-opt" + (i === selectedIdx ? " selected" : ""),
            title: entry.item.caption ? `${basename(entry.item.path)} — ${entry.item.caption}` : entry.item.path,
            onclick: e => { e.stopPropagation(); openPicker = null; onPick(i); }
          },
            el("div", { class: "picker-opt-thumb" },
              el("img", { src: entry.item.raw_url, alt: basename(entry.item.path), loading: "lazy" }),
              el("span", { class: "thumb-num", text: String(entry.idx + 1) })
            ),
            el("span", { class: "picker-opt-name", text: entry.item.caption || basename(entry.item.path) })
          ));
        });
        wrap.append(el("div", { class: "picker-popover", onclick: e => e.stopPropagation() },
          el("div", { class: "picker-title", text: `选择 ${side} 侧对比图片` }),
          grid
        ));
      }
      return wrap;
    };
    bar.append(
      makePicker("A", compareA, v => { compareA = v; render(); }),
      el("button", {
        type: "button",
        class: "icon-btn",
        title: "互换 A / B 两侧图片",
        onclick: () => { const t = compareA; compareA = compareB; compareB = t; openPicker = null; render(); }
      }, icon("swap", 14)),
      makePicker("B", compareB, v => { compareB = v; render(); })
    );
  }
  bar.append(el("div", { class: "seg-group" },
    el("button", { type: "button", class: "seg-btn" + (compareStyle === "slider" ? " active" : ""), text: "滑块叠印", onclick: () => { compareStyle = "slider"; render(); } }),
    el("button", { type: "button", class: "seg-btn" + (compareStyle === "side" ? " active" : ""), text: "双图并排", onclick: () => { compareStyle = "side"; render(); } })
  ));
  studio.append(bar);

  const canvas = el("div", { class: "compare-canvas" });
  if (compareStyle === "side") {
    canvas.append(el("div", { class: "compare-side-grid" },
      el("div", { class: "compare-pane" },
        el("img", { src: leftObj.item.raw_url, alt: leftObj.item.path }),
        el("span", { class: "compare-tag", text: leftObj.item.caption || basename(leftObj.item.path) })
      ),
      el("div", { class: "compare-pane" },
        el("img", { src: rightObj.item.raw_url, alt: rightObj.item.path }),
        el("span", { class: "compare-tag", text: rightObj.item.caption || basename(rightObj.item.path) })
      )
    ));
  } else {
    const overlay = el("div", { class: "curtain-overlay" }, el("img", { src: leftObj.item.raw_url, alt: leftObj.item.path, draggable: "false" }));
    const line = el("div", { class: "curtain-line" }, el("div", { class: "curtain-knob" }, icon("chevronsLR", 15)));
    const frame = el("div", { class: "curtain-frame" },
      el("img", { class: "curtain-base", src: rightObj.item.raw_url, alt: rightObj.item.path, draggable: "false" }),
      overlay,
      line,
      el("span", { class: "curtain-badge left", text: `A · ${shortName(basename(leftObj.item.path), 20)}` }),
      el("span", { class: "curtain-badge right", text: `B · ${shortName(basename(rightObj.item.path), 20)}` })
    );
    const setPct = pct => {
      const clamped = Math.max(0, Math.min(100, pct));
      overlay.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
      line.style.left = clamped + "%";
    };
    setPct(50);
    let dragging = false;
    const updateFromClientX = clientX => {
      const rect = frame.getBoundingClientRect();
      if (rect.width > 0) setPct(((clientX - rect.left) / rect.width) * 100);
    };
    frame.addEventListener("dragstart", e => e.preventDefault());
    frame.addEventListener("pointerdown", e => {
      e.preventDefault();
      dragging = true;
      frame.classList.add("dragging");
      frame.setPointerCapture(e.pointerId);
      updateFromClientX(e.clientX);
    });
    frame.addEventListener("pointermove", e => { if (dragging) updateFromClientX(e.clientX); });
    const stopDrag = () => { dragging = false; frame.classList.remove("dragging"); };
    frame.addEventListener("pointerup", stopDrag);
    frame.addEventListener("pointercancel", stopDrag);
    canvas.append(frame);
  }
  studio.append(canvas);
  stageEl.append(studio);
}

async function loadPdfJs() {
  if (!pdfModulePromise) {
    pdfModulePromise = import("/assets/pdfjs/build/pdf.min.mjs").then(mod => {
      mod.GlobalWorkerOptions.workerSrc = "/assets/pdfjs/build/pdf.worker.min.mjs";
      return mod;
    });
  }
  return pdfModulePromise;
}

async function renderPdf(item) {
  const scroll = el("div", { class: "pdf-scroll" }, el("span", { class: "file-dim", text: "正在加载 PDF..." }));
  stageEl.append(scroll);
  try {
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({
      url: item.raw_url,
      cMapUrl: "/assets/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/assets/pdfjs/standard_fonts/"
    }).promise;
    pdfTotalPages = doc.numPages;
    pdfCurrentPage = 1;
    renderToolbar();
    scroll.innerHTML = "";
    const holders = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const holder = el("div", { class: "pdf-page", "data-page": String(p) },
        el("span", { class: "file-dim", text: `第 ${p} / ${doc.numPages} 页` })
      );
      scroll.append(holder);
      holders.push(holder);
    }
    const rendered = new Set();
    const draw = async holder => {
      const num = Number(holder.dataset.page);
      if (rendered.has(num)) return;
      rendered.add(num);
      const page = await doc.getPage(num);
      const viewport = page.getViewport({ scale: pdfScale });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = Math.floor(viewport.width) + "px";
      canvas.style.height = Math.floor(viewport.height) + "px";
      const ctx = canvas.getContext("2d");
      ctx.scale(dpr, dpr);
      holder.innerHTML = "";
      holder.append(canvas);
      await page.render({ canvasContext: ctx, viewport }).promise;
    };
    pdfObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          pdfCurrentPage = Number(entry.target.dataset.page);
          const lbl = stageEl.querySelector(".dock-btn.label");
          if (lbl) lbl.textContent = `${pdfCurrentPage}/${pdfTotalPages}`;
          void draw(entry.target);
        }
      }
    }, { root: scroll, rootMargin: "320px 0px" });
    holders.forEach(h => pdfObserver.observe(h));
  } catch (err) {
    scroll.innerHTML = "";
    renderInfoCard(item, true, "PDF 预览加载失败：" + String(err?.message || err));
  }
}

function parseCsv(text, delimiter) {
  const rows = [];
  let row = [], cell = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

async function renderCsv(item) {
  const scroll = el("div", { class: "doc-scroll" }, el("span", { class: "file-dim", text: "正在加载表格..." }));
  stageEl.append(scroll);
  const limit = 512 * 1024;
  const res = await fetch(item.raw_url, { headers: { Range: `bytes=0-${limit - 1}` } });
  const rows = parseCsv(await res.text(), item.path.toLowerCase().endsWith(".tsv") ? "\t" : ",");
  const header = rows[0] || [];
  const body = rows.slice(1, 501);
  scroll.innerHTML = "";
  const search = el("input", { class: "csv-search", type: "search", placeholder: "筛选行..." });
  const tbody = el("tbody");
  const draw = q => {
    tbody.innerHTML = "";
    const needle = q.trim().toLowerCase();
    body.forEach((r, idx) => {
      if (needle && !r.some(c => c.toLowerCase().includes(needle))) return;
      tbody.append(el("tr", {}, el("td", { text: String(idx + 1) }), ...header.map((_, ci) => el("td", { text: r[ci] ?? "" }))));
    });
  };
  search.addEventListener("input", () => draw(search.value));
  draw("");
  const sheet = el("div", { class: "doc-sheet" },
    el("div", { class: "doc-bar" },
      el("span", { text: item.size_bytes > limit ? "仅预览前 512 KB（最多 500 行），完整数据请下载" : `共 ${Math.max(0, rows.length - 1)} 行` }),
      search
    ),
    el("div", { class: "csv-wrap" }, el("table", { class: "csv-table" },
      el("thead", {}, el("tr", {}, el("th", { text: "#" }), ...header.map(h => el("th", { text: h })))),
      tbody
    ))
  );
  scroll.append(sheet);
}

async function renderTextOrMd(item) {
  const scroll = el("div", { class: "doc-scroll" }, el("span", { class: "file-dim", text: "正在加载文档..." }));
  stageEl.append(scroll);
  const limit = 256 * 1024;
  const res = await fetch(item.raw_url, { headers: { Range: `bytes=0-${limit - 1}` } });
  const text = await res.text();
  scroll.innerHTML = "";
  const sheet = el("div", { class: "doc-sheet" });
  if (item.size_bytes > limit) {
    sheet.append(el("div", { class: "doc-bar", text: "仅预览前 256 KB，完整内容请下载原文件。" }));
  }
  if (item.kind === "markdown") {
    const box = el("div", { class: "md-body" });
    let inCode = false, codeLines = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("```")) {
        if (inCode) { box.append(el("pre", {}, el("code", { text: codeLines.join("\n") }))); codeLines = []; inCode = false; }
        else inCode = true;
        continue;
      }
      if (inCode) { codeLines.push(line); continue; }
      const h = /^(#{1,3})\s+(.*)$/.exec(line);
      if (h) box.append(el("h" + h[1].length, { text: h[2] }));
      else if (line.trim()) box.append(el("p", { text: line }));
    }
    if (codeLines.length) box.append(el("pre", {}, el("code", { text: codeLines.join("\n") })));
    sheet.append(box);
  } else {
    sheet.append(el("pre", { class: "text-pre", text }));
  }
  scroll.append(sheet);
}

function renderInfoCard(item, missing = false, customMsg = null) {
  const card = el("div", { class: "info-card" },
    el("div", { class: "info-icon" + (missing ? " missing" : "") }, icon(missing ? "alert" : kindIconName(item.kind), 26)),
    el("div", { class: "info-title", text: missing ? "本机原文件已不在原路径" : basename(item.path) }),
    el("div", { class: "info-meta", text: customMsg || (missing ? item.path : [formatBytes(item.size_bytes), item.mime_type, formatTime(item.mtime_ms)].filter(Boolean).join(" · ")) })
  );
  if (item.caption) card.append(el("div", { class: "info-caption", text: (missing ? "历史说明：" : "") + item.caption }));
  if (!missing && item.download_url) {
    card.append(el("a", { class: "action-btn primary", href: item.download_url, download: basename(item.path) }, icon("download", 14), "下载原文件"));
  }
  stageEl.append(el("div", { class: "card-stage" }, card));
}

function render() {
  if (pdfObserver) { pdfObserver.disconnect(); pdfObserver = null; }
  syncSafeBottom();
  syncTheme();
  renderToolbar();
  renderRail();

  stageEl.innerHTML = "";
  const item = items[activeIndex];
  stageEl.classList.toggle("checkerboard", checkerboard && viewMode === "stage" && item?.exists && item?.kind === "image");

  if (viewMode === "grid") { renderGallery(); return; }
  if (viewMode === "compare") { renderCompare(); return; }
  if (!item) { stageEl.append(el("span", { class: "file-dim", text: "无可预览项目" })); return; }

  renderStageOverlays(item);
  if (!item.exists) { renderInfoCard(item, true); return; }

  switch (item.kind) {
    case "image": renderImage(item); break;
    case "pdf": void renderPdf(item); break;
    case "video":
      stageEl.append(el("div", { class: "media-wrap" }, el("video", { class: "media-player", src: item.raw_url, controls: true, playsinline: true, preload: "metadata" })));
      break;
    case "audio":
      stageEl.append(el("div", { class: "card-stage" }, el("div", { class: "audio-card" },
        el("div", { class: "info-title", text: basename(item.path) }),
        item.caption ? el("div", { class: "info-caption", text: item.caption }) : null,
        el("audio", { src: item.raw_url, controls: true, preload: "metadata" })
      )));
      break;
    case "csv": void renderCsv(item); break;
    case "markdown":
    case "text": void renderTextOrMd(item); break;
    default: renderInfoCard(item, false); break;
  }
}

document.addEventListener("fullscreenchange", syncSafeBottom);
document.addEventListener("click", () => {
  if (openPicker || dlMenuOpen) { openPicker = null; dlMenuOpen = false; render(); }
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && (openPicker || dlMenuOpen)) { openPicker = null; dlMenuOpen = false; render(); return; }
  if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
  if (e.key === "ArrowLeft" && viewMode === "stage" && items.length > 1) selectItem(activeIndex - 1);
  else if (e.key === "ArrowRight" && viewMode === "stage" && items.length > 1) selectItem(activeIndex + 1);
  else if ((e.key === "g" || e.key === "G") && items.length > 1) { viewMode = viewMode === "grid" ? "stage" : "grid"; render(); }
  else if (e.key === "0" && viewMode === "stage") { imgZoom = 1; imgPanX = 0; imgPanY = 0; applyImageTransform(); }
  else if ((e.key === "+" || e.key === "=") && viewMode === "stage") { imgZoom = Math.min(8, +(imgZoom * 1.25).toFixed(2)); applyImageTransform(); }
  else if (e.key === "-" && viewMode === "stage") { imgZoom = Math.max(0.25, +(imgZoom / 1.25).toFixed(2)); applyImageTransform(); }
});

render();
