const rawJson = document.getElementById("view-data")?.textContent || "{}";
const viewData = JSON.parse(rawJson);
const items = Array.isArray(viewData.items) ? viewData.items : [];

const titleEl = document.getElementById("view-title");
const counterEl = document.getElementById("view-counter");
const tabsEl = document.getElementById("view-tabs");
const controlsEl = document.getElementById("view-controls");
const stageEl = document.getElementById("view-stage");
const captionBarEl = document.getElementById("caption-bar");
const captionTextEl = document.getElementById("caption-text");
const captionMetaEl = document.getElementById("caption-meta");

let activeIndex = 0;
let compareMode = null; // null | "slider" | "side"
let checkerboard = false;
let imgZoom = 1;
let pdfScale = 1.2;
let pdfObserver = null;
let pdfModulePromise = null;

function basename(p) {
  const idx = p.lastIndexOf("/");
  return idx >= 0 ? p.slice(idx + 1) : p;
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

function validImageItems() {
  return items.filter(it => it.exists && it.kind === "image");
}

function renderTabs() {
  tabsEl.innerHTML = "";
  if (items.length <= 1) return;
  items.forEach((item, idx) => {
    const label = `${idx + 1}. ${basename(item.path)}`;
    const btn = el("button", {
      type: "button",
      class: "tab" + (!compareMode && idx === activeIndex ? " active" : "") + (item.exists ? "" : " missing"),
      title: item.path,
      text: label,
      onclick: () => { compareMode = null; activeIndex = idx; render(); }
    });
    tabsEl.append(btn);
  });
}

function renderControls(item) {
  controlsEl.innerHTML = "";
  const imgs = validImageItems();
  if (imgs.length === 2) {
    controlsEl.append(
      el("button", {
        type: "button",
        class: "btn" + (compareMode === "slider" ? " active" : ""),
        text: "滑块对比",
        onclick: () => { compareMode = compareMode === "slider" ? null : "slider"; render(); }
      }),
      el("button", {
        type: "button",
        class: "btn" + (compareMode === "side" ? " active" : ""),
        text: "并排对比",
        onclick: () => { compareMode = compareMode === "side" ? null : "side"; render(); }
      })
    );
  }

  if (!compareMode && item && item.exists && item.kind === "image") {
    controlsEl.append(
      el("button", { type: "button", class: "btn", text: "−", onclick: () => setImgZoom(Math.max(0.25, imgZoom - 0.25)) }),
      el("button", { type: "button", class: "btn", text: Math.round(imgZoom * 100) + "%", onclick: () => setImgZoom(1) }),
      el("button", { type: "button", class: "btn", text: "+", onclick: () => setImgZoom(Math.min(5, imgZoom + 0.25)) }),
      el("button", {
        type: "button",
        class: "btn" + (checkerboard ? " active" : ""),
        text: "棋盘格",
        onclick: () => { checkerboard = !checkerboard; stageEl.classList.toggle("checkerboard", checkerboard); renderControls(item); }
      })
    );
  }

  if (!compareMode && item && item.exists && item.kind === "pdf") {
    controlsEl.append(
      el("button", { type: "button", class: "btn", text: "−", onclick: () => { pdfScale = Math.max(0.6, +(pdfScale - 0.2).toFixed(2)); render(); } }),
      el("button", { type: "button", class: "btn", text: Math.round(pdfScale * 100) + "%", onclick: () => { pdfScale = 1.2; render(); } }),
      el("button", { type: "button", class: "btn", text: "+", onclick: () => { pdfScale = Math.min(3, +(pdfScale + 0.2).toFixed(2)); render(); } })
    );
  }

  if (!compareMode && item && item.exists && item.download_url) {
    controlsEl.append(el("a", {
      class: "link-btn primary",
      href: item.download_url,
      download: basename(item.path),
      text: "下载原件"
    }));
  }

  if (viewData.view_url && window.self !== window.top) {
    controlsEl.append(el("a", {
      class: "link-btn",
      href: viewData.view_url,
      target: "_blank",
      rel: "noopener noreferrer",
      text: "新窗口"
    }));
  }
}

function setImgZoom(next) {
  imgZoom = next;
  const img = stageEl.querySelector(".img-viewport img");
  if (img) img.style.transform = `scale(${imgZoom})`;
  renderControls(items[activeIndex]);
}

function renderCaption(item) {
  if (compareMode || !item) {
    captionBarEl.hidden = true;
    return;
  }
  const hasCaption = Boolean(item.caption);
  const metaParts = [];
  if (item.path) metaParts.push(item.path);
  if (item.exists && typeof item.size_bytes === "number") metaParts.push(formatBytes(item.size_bytes));
  if (!hasCaption && !metaParts.length) {
    captionBarEl.hidden = true;
    return;
  }
  captionBarEl.hidden = false;
  captionTextEl.textContent = item.caption || basename(item.path);
  captionMetaEl.textContent = metaParts.join(" · ");
}

function renderMissing(item) {
  const card = el("div", { class: "card" },
    el("div", { class: "card-icon missing", text: "?" }),
    el("div", { class: "card-name", text: "本机原文件已不在原路径" }),
    el("div", { class: "card-meta", text: item.path })
  );
  if (item.caption) {
    card.append(el("div", { class: "card-caption", text: "历史说明：" + item.caption }));
  }
  stageEl.append(card);
}

function renderCompare(imgs) {
  const [left, right] = imgs;
  if (compareMode === "side") {
    const wrap = el("div", { class: "compare-wrap" },
      el("div", { class: "compare-side" },
        el("img", { src: left.raw_url, alt: left.path }),
        el("div", { class: "compare-label", text: left.caption || basename(left.path) })
      ),
      el("div", { class: "compare-side" },
        el("img", { src: right.raw_url, alt: right.path }),
        el("div", { class: "compare-label", text: right.caption || basename(right.path) })
      )
    );
    stageEl.append(wrap);
    return;
  }
  const overlay = el("div", { class: "slider-overlay" }, el("img", { src: left.raw_url, alt: left.path }));
  const handle = el("div", { class: "slider-handle" });
  const range = el("input", { type: "range", min: "0", max: "100", value: "50", class: "slider-range" });
  const update = val => {
    const pct = Number(val);
    overlay.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    handle.style.left = pct + "%";
  };
  range.addEventListener("input", () => update(range.value));
  update(50);
  const box = el("div", { class: "slider-box" },
    el("img", { src: right.raw_url, alt: right.path }),
    overlay,
    handle,
    range
  );
  stageEl.append(box);
}

function renderImage(item) {
  imgZoom = 1;
  const img = el("img", { src: item.raw_url, alt: item.path });
  img.addEventListener("load", () => {
    if (img.naturalWidth && img.naturalHeight) {
      captionMetaEl.textContent = `${item.path} · ${img.naturalWidth}×${img.naturalHeight} · ${formatBytes(item.size_bytes)}`;
    }
  });
  const viewport = el("div", { class: "img-viewport" }, img);
  viewport.addEventListener("wheel", e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.2 : -0.2;
    setImgZoom(Math.min(5, Math.max(0.25, +(imgZoom + delta).toFixed(2))));
  }, { passive: false });
  stageEl.append(viewport);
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
  const scroll = el("div", { class: "pdf-scroll" }, el("div", { class: "card-meta", text: "正在加载 PDF..." }));
  stageEl.append(scroll);
  try {
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({
      url: item.raw_url,
      cMapUrl: "/assets/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/assets/pdfjs/standard_fonts/"
    }).promise;
    scroll.innerHTML = "";
    const pageEls = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const holder = el("div", { class: "pdf-page", "data-page": String(p) },
        el("div", { class: "card-meta", text: `第 ${p} / ${doc.numPages} 页` })
      );
      scroll.append(holder);
      pageEls.push(holder);
    }
    const rendered = new Set();
    const renderPage = async holder => {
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
        if (entry.isIntersecting) void renderPage(entry.target);
      }
    }, { root: scroll, rootMargin: "300px 0px" });
    pageEls.forEach(holder => pdfObserver.observe(holder));
  } catch (err) {
    scroll.innerHTML = "";
    scroll.append(el("div", { class: "card" },
      el("div", { class: "card-icon missing", text: "PDF" }),
      el("div", { class: "card-name", text: "PDF 预览加载失败" }),
      el("div", { class: "card-meta", text: String(err && err.message ? err.message : err) }),
      el("a", { class: "link-btn primary", href: item.download_url, download: basename(item.path), text: "下载原文件" })
    ));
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
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell); cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

async function renderCsv(item) {
  const wrap = el("div", { class: "doc-wrap" }, el("div", { class: "card-meta", text: "正在加载表格..." }));
  stageEl.append(wrap);
  const limit = 512 * 1024;
  const res = await fetch(item.raw_url, { headers: { Range: `bytes=0-${limit - 1}` } });
  const text = await res.text();
  const truncated = item.size_bytes > limit;
  const delimiter = item.path.toLowerCase().endsWith(".tsv") ? "\t" : ",";
  const rows = parseCsv(text, delimiter);
  const header = rows[0] || [];
  const body = rows.slice(1, 501);
  wrap.innerHTML = "";
  const filterInput = el("input", { class: "csv-filter", type: "search", placeholder: "筛选行..." });
  const banner = el("div", { class: "doc-banner" },
    el("span", { text: truncated ? `预览前 512 KB（最多 500 行），完整数据请下载原件` : `共 ${rows.length - 1} 行` }),
    filterInput
  );
  const table = el("table", { class: "csv-table" });
  const thead = el("thead", {}, el("tr", {}, el("th", { text: "#" }), ...header.map(h => el("th", { text: h }))));
  const tbody = el("tbody");
  const drawRows = q => {
    tbody.innerHTML = "";
    const needle = q.trim().toLowerCase();
    body.forEach((r, idx) => {
      if (needle && !r.some(c => c.toLowerCase().includes(needle))) return;
      tbody.append(el("tr", {}, el("td", { text: String(idx + 1) }), ...header.map((_, ci) => el("td", { text: r[ci] ?? "" }))));
    });
  };
  filterInput.addEventListener("input", () => drawRows(filterInput.value));
  drawRows("");
  table.append(thead, tbody);
  wrap.append(banner, table);
}

async function renderTextOrMd(item) {
  const wrap = el("div", { class: "doc-wrap" }, el("div", { class: "card-meta", text: "正在加载内容..." }));
  stageEl.append(wrap);
  const limit = 256 * 1024;
  const res = await fetch(item.raw_url, { headers: { Range: `bytes=0-${limit - 1}` } });
  const text = await res.text();
  wrap.innerHTML = "";
  if (item.size_bytes > limit) {
    wrap.append(el("div", { class: "doc-banner", text: "仅预览前 256 KB，完整内容请下载原文件。" }));
  }
  if (item.kind === "markdown") {
    const box = el("div", { class: "md-body" });
    const lines = text.split(/\r?\n/);
    let inCode = false, codeLines = [];
    for (const line of lines) {
      if (line.startsWith("```")) {
        if (inCode) {
          box.append(el("pre", {}, el("code", { text: codeLines.join("\n") })));
          codeLines = [];
          inCode = false;
        } else {
          inCode = true;
        }
        continue;
      }
      if (inCode) { codeLines.push(line); continue; }
      const h = /^(#{1,3})\s+(.*)$/.exec(line);
      if (h) box.append(el("h" + h[1].length, { text: h[2] }));
      else if (line.trim()) box.append(el("p", { text: line }));
    }
    if (codeLines.length) box.append(el("pre", {}, el("code", { text: codeLines.join("\n") })));
    wrap.append(box);
  } else {
    wrap.append(el("pre", { class: "text-pre", text }));
  }
}

function renderMetadataCard(item) {
  const ext = (item.path.split(".").pop() || "FILE").toUpperCase().slice(0, 6);
  const card = el("div", { class: "card" },
    el("div", { class: "card-icon", text: ext }),
    el("div", { class: "card-name", text: basename(item.path) }),
    el("div", { class: "card-meta", text: [formatBytes(item.size_bytes), item.mime_type, formatTime(item.mtime_ms)].filter(Boolean).join(" · ") })
  );
  if (item.caption) card.append(el("div", { class: "card-caption", text: item.caption }));
  card.append(el("a", { class: "link-btn primary", href: item.download_url, download: basename(item.path), text: "下载原文件" }));
  stageEl.append(card);
}

function render() {
  if (pdfObserver) { pdfObserver.disconnect(); pdfObserver = null; }
  const item = items[activeIndex];
  titleEl.textContent = viewData.title || (item ? basename(item.path) : "预览");
  counterEl.textContent = items.length ? `${activeIndex + 1} / ${items.length}` : "0 / 0";
  counterEl.hidden = items.length <= 1;
  renderTabs();
  renderControls(item);
  renderCaption(item);
  stageEl.innerHTML = "";
  stageEl.classList.toggle("checkerboard", checkerboard && !compareMode && item?.kind === "image");

  if (compareMode) {
    renderCompare(validImageItems());
    return;
  }
  if (!item) {
    stageEl.append(el("div", { class: "card-meta", text: "无可预览项目" }));
    return;
  }
  if (!item.exists) {
    renderMissing(item);
    return;
  }
  switch (item.kind) {
    case "image": renderImage(item); break;
    case "pdf": void renderPdf(item); break;
    case "video":
      stageEl.append(el("video", { class: "media-player", src: item.raw_url, controls: true, playsinline: true, preload: "metadata" }));
      break;
    case "audio":
      stageEl.append(el("div", { class: "audio-box" },
        el("div", { class: "card-name", text: basename(item.path) }),
        el("audio", { src: item.raw_url, controls: true, preload: "metadata" })
      ));
      break;
    case "csv": void renderCsv(item); break;
    case "markdown":
    case "text": void renderTextOrMd(item); break;
    default: renderMetadataCard(item); break;
  }
}

render();
