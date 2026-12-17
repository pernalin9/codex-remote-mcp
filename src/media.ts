import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { checked, checkedFile, fileError, openRegularFile, parts, permitted, resolveAttachmentPath } from "./file-ops.js";
import { type Jobs, RepoBusyError } from "./jobs.js";
import { exposedDirectory, isProjectlessDirectory } from "./projects.js";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const VIEW_ID_LEN = 12;
const VIEW_ID_RE = /^[0-9A-Za-z]{12}$/;
const MAX_STREAM_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ZIP_BYTES = 500 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Fd(fd: number, size: number): number {
  const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, size)));
  let crc = 0xffffffff;
  let pos = 0;
  while (pos < size) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
    if (!n) break;
    for (let i = 0; i < n; i++) crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    pos += n;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipLocalHeader(nameBuf: Buffer, crc: number, size: number): Buffer {
  const h = Buffer.alloc(30 + nameBuf.length);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);      // version needed
  h.writeUInt16LE(0x0800, 6);  // UTF-8 filename
  h.writeUInt16LE(0, 8);       // STORE
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(size, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(h, 30);
  return h;
}

function zipCentralHeader(nameBuf: Buffer, crc: number, size: number, offset: number): Buffer {
  const h = Buffer.alloc(46 + nameBuf.length);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(20, 4);      // version made by
  h.writeUInt16LE(20, 6);      // version needed
  h.writeUInt16LE(0x0800, 8);  // UTF-8 filename
  h.writeUInt16LE(0, 10);      // STORE
  h.writeUInt32LE(crc, 16);
  h.writeUInt32LE(size, 20);
  h.writeUInt32LE(size, 24);
  h.writeUInt16LE(nameBuf.length, 28);
  h.writeUInt32LE(offset, 42);
  nameBuf.copy(h, 46);
  return h;
}

function zipEocd(count: number, cdSize: number, cdOffset: number): Buffer {
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(count, 8);
  e.writeUInt16LE(count, 10);
  e.writeUInt32LE(cdSize, 12);
  e.writeUInt32LE(cdOffset, 16);
  return e;
}
const UPLOAD_TTL_SEC = 900;
const BLOCKED_UPLOAD_EXTS = new Set(
  ".exe .dll .so .dylib .msi .bat .cmd .com .scr .pif .vbs .vbe .js .cjs .mjs .ts .ps1 .psm1 .sh .bash .zsh .reg .lnk .hta .jar .py .rb .php".split(" ")
);

const MIME_MAP: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".svg": "image/svg+xml", ".bmp": "image/bmp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/mp4",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".flac": "audio/flac",
  ".csv": "text/csv; charset=utf-8", ".tsv": "text/tab-separated-values; charset=utf-8",
  ".md": "text/markdown; charset=utf-8", ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".log": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".yaml": "text/plain; charset=utf-8", ".yml": "text/plain; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip", ".7z": "application/x-7z-compressed", ".gz": "application/gzip", ".tar": "application/x-tar"
};

export type MediaKind = "image" | "pdf" | "video" | "audio" | "csv" | "markdown" | "text" | "office" | "binary";
export interface MediaItemInput { path: string; caption?: string }
interface StoredItem { path: string; caption?: string }
interface ViewRow { id: string; root: string; title: string | null; items_json: string; created_at: number }
interface TicketRow { hash: string; root: string; rel_path: string; is_inbox: number; overwrite: number; max_bytes: number; expires_at: number }

const nowSec = () => Math.floor(Date.now() / 1000);
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

function generateBase62Id(length = VIEW_ID_LEN): string {
  let out = "";
  while (out.length < length) {
    const buf = randomBytes(length * 2);
    for (const byte of buf) {
      if (byte < 248) {
        out += BASE62[byte % 62];
        if (out.length === length) break;
      }
    }
  }
  return out;
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function safeJsonScript(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
}

function mimeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] ?? "application/octet-stream";
}

function kindFor(filePath: string): MediaKind {
  const ext = path.extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".bmp", ".avif"].includes(ext)) return "image";
  if (ext === ".pdf") return "pdf";
  if ([".mp4", ".webm", ".mov", ".m4v"].includes(ext)) return "video";
  if ([".mp3", ".wav", ".m4a", ".ogg", ".flac"].includes(ext)) return "audio";
  if ([".csv", ".tsv"].includes(ext)) return "csv";
  if ([".md", ".markdown"].includes(ext)) return "markdown";
  if ([".txt", ".log", ".json", ".yaml", ".yml"].includes(ext)) return "text";
  if ([".docx", ".xlsx", ".pptx", ".doc", ".xls", ".ppt"].includes(ext)) return "office";
  return "binary";
}

function contentDisposition(disposition: "inline" | "attachment", filename: string): string {
  const safeAscii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_") || "file";
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${disposition}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

function buildCanvasHtml(viewUrl: string, title?: string): string {
  const safeTitle = escapeHtml(title || "Codex 预览");
  const safeUrl = escapeHtml(viewUrl);
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>\n` +
    `<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;background:#f6f7f9}</style></head>\n` +
    `<body><iframe src="${safeUrl}" allow="fullscreen; clipboard-write" allowfullscreen></iframe></body></html>`
  );
}

function assertUploadPathAllowed(relPath: string): void {
  permitted(relPath);
  const ext = path.extname(relPath).toLowerCase();
  if (BLOCKED_UPLOAD_EXTS.has(ext)) throw Error("blocked_executable_extension");
}

function ensureSafeParentDir(root: string, dirParts: string[], create: boolean): string {
  let dir = root;
  for (const name of dirParts) {
    dir = path.join(dir, name);
    if (!fs.existsSync(dir)) {
      if (!create) return dir;
      fs.mkdirSync(dir);
    }
    if (fs.lstatSync(dir).isSymbolicLink() || !fs.statSync(dir).isDirectory()) throw Error("invalid_path");
    dir = checked(root, dir);
  }
  return dir;
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return "invalid";
  const [, startStr, endStr] = match;
  if (size === 0 || (!startStr && !endStr)) return "invalid";
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startStr);
  const end = endStr ? Math.min(size - 1, Number(endStr)) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || start > end) return "invalid";
  return { start, end };
}

function writeRawStream(req: Request, destPath: string, maxBytes: number): Promise<{ size: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath, { flags: "wx", mode: 0o600 });
    const hash = createHash("sha256");
    let size = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      out.destroy();
      reject(err);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) { fail(Error("file_too_large")); return; }
      hash.update(chunk);
      if (!out.write(chunk)) req.pause();
    });
    out.on("drain", () => req.resume());
    req.on("aborted", () => fail(Error("upload_aborted")));
    req.on("error", () => fail(Error("upload_aborted")));
    out.on("error", err => fail(err));
    req.on("end", () => {
      if (settled) return;
      out.end();
    });
    out.on("finish", () => {
      if (settled) return;
      settled = true;
      resolve({ size, sha256: hash.digest("hex") });
    });
  });
}

function writeSingleMultipartStream(req: Request, boundary: string, destPath: string, maxBytes: number): Promise<{ size: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const overheadLimit = maxBytes + 64 * 1024;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > overheadLimit) { fail(Error("file_too_large")); return; }
      chunks.push(chunk);
    });
    req.on("aborted", () => fail(Error("upload_aborted")));
    req.on("error", () => fail(Error("upload_aborted")));
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const body = Buffer.concat(chunks);
        const delim = Buffer.from("--" + boundary);
        const first = body.indexOf(delim);
        if (first < 0) return reject(Error("invalid_multipart"));
        const headerStart = first + delim.length + 2; // skip \r\n
        const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), headerStart);
        if (headerEnd < 0) return reject(Error("invalid_multipart"));
        const dataStart = headerEnd + 4;
        const nextDelim = body.indexOf(Buffer.from("\r\n--" + boundary), dataStart);
        if (nextDelim < 0) return reject(Error("invalid_multipart"));
        const afterDelim = nextDelim + 2 + delim.length;
        const isClosing = body.subarray(afterDelim, afterDelim + 2).toString("ascii") === "--";
        if (!isClosing) return reject(Error("use_put_or_single_file_multipart"));
        const fileData = body.subarray(dataStart, nextDelim);
        if (fileData.length > maxBytes) return reject(Error("file_too_large"));
        fs.writeFileSync(destPath, fileData, { flag: "wx", mode: 0o600 });
        resolve({ size: fileData.length, sha256: createHash("sha256").update(fileData).digest("hex") });
      } catch (err) {
        reject(err instanceof Error ? err : Error("upload_failed"));
      }
    });
  });
}

function renderViewerHtml(data: unknown, title: string, cssVer: string | null, jsVer: string | null): string {
  const cssHref = cssVer ? `/assets/viewer.css?v=${cssVer}` : "/assets/viewer.css";
  const jsHref = jsVer ? `/assets/viewer.js?v=${jsVer}` : "/assets/viewer.js";
  return `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${cssHref}">
</head><body>
<div class="studio" id="studio-root">
  <header class="toolbar" id="studio-toolbar">
    <div class="toolbar-left" id="toolbar-left"></div>
    <div class="toolbar-center" id="toolbar-center"></div>
    <div class="toolbar-right" id="toolbar-right"></div>
  </header>
  <div class="workspace" id="studio-workspace">
    <aside class="rail" id="thumb-rail" hidden aria-label="文件缩略导航"></aside>
    <main class="stage" id="view-stage"></main>
  </div>
</div>
<script type="application/json" id="view-data">${safeJsonScript(data)}</script>
<script type="module" src="${jsHref}"></script>
</body></html>`;
}

export function installMedia(app: express.Express, db: DatabaseSync, base: string, jobs: Jobs) {
  db.exec([
    "CREATE TABLE IF NOT EXISTS media_views(id TEXT PRIMARY KEY, root TEXT NOT NULL, title TEXT, items_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS upload_tickets(hash TEXT PRIMARY KEY, root TEXT NOT NULL, rel_path TEXT NOT NULL, is_inbox INTEGER NOT NULL, overwrite INTEGER NOT NULL, max_bytes INTEGER NOT NULL, expires_at INTEGER NOT NULL)"
  ].join(";"));

  const assetsDir = fileURLToPath(new URL("../assets/", import.meta.url));
  type AssetSnapshot = { mtimeMs: number; size: number; version: string; body: Buffer };
  const assetCache = new Map<string, AssetSnapshot>();
  const getAsset = (name: string): AssetSnapshot | null => {
    const filePath = path.join(assetsDir, name);
    try {
      const stat = fs.statSync(filePath);
      const cached = assetCache.get(name);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
      const body = fs.readFileSync(filePath);
      const version = createHash("sha256").update(body).digest("hex").slice(0, 16);
      const snap: AssetSnapshot = { mtimeMs: stat.mtimeMs, size: stat.size, version, body };
      assetCache.set(name, snap);
      return snap;
    } catch {
      assetCache.delete(name);
      return null;
    }
  };
  const serveViewerAsset = (name: string, contentType: string) => (req: Request, res: Response) => {
    const asset = getAsset(name);
    if (!asset) {
      res.set("Cache-Control", "private, no-store").sendStatus(404);
      return;
    }
    const queryKeys = Object.keys(req.query);
    const matched = queryKeys.length === 1 && typeof req.query.v === "string" && req.query.v === asset.version;
    res.set({
      "Cache-Control": matched ? "public, max-age=31536000, immutable" : "private, no-cache",
      "ETag": `"${asset.version}"`,
      "Last-Modified": new Date(asset.mtimeMs).toUTCString()
    });
    res.type(contentType).send(asset.body);
  };
  app.get("/assets/viewer.css", serveViewerAsset("viewer.css", "css"));
  app.get("/assets/viewer.js", serveViewerAsset("viewer.js", "application/javascript"));

  try {
    const pdfPkg = fileURLToPath(import.meta.resolve("pdfjs-dist/package.json"));
    const pdfRoot = path.dirname(pdfPkg);
    for (const sub of ["build", "cmaps", "standard_fonts"]) {
      const subDir = path.join(pdfRoot, sub);
      if (fs.existsSync(subDir)) {
        app.use("/assets/pdfjs/" + sub, express.static(subDir, { maxAge: "365d", immutable: true, fallthrough: false }));
      }
    }
  } catch { /* pdfjs-dist optional in minimal fixtures */ }

  let missUntil = 0, missCount = 0;
  function checkMissBudget(res: Response): boolean {
    const t = nowSec();
    if (t >= missUntil) { missCount = 0; missUntil = t + 60; }
    if (++missCount > 60) {
      res.set({ "Retry-After": String(Math.max(1, missUntil - t)), "Cache-Control": "private, no-store" });
      res.status(429).json({ error: "rate_limited" });
      return false;
    }
    return true;
  }

  function inspectItem(root: string, id: string, idx: number, item: StoredItem) {
    const raw_url = `${base}/f/${id}/${idx}`;
    const download_url = `${raw_url}?download=1`;
    try {
      const { fd, stat } = openRegularFile(root, item.path, MAX_STREAM_BYTES);
      fs.closeSync(fd);
      return {
        index: idx,
        path: item.path,
        caption: item.caption ?? null,
        exists: true,
        size_bytes: stat.size,
        mtime_ms: Math.trunc(stat.mtimeMs),
        mime_type: mimeFor(item.path),
        kind: kindFor(item.path),
        raw_url,
        download_url
      };
    } catch {
      return {
        index: idx,
        path: item.path,
        caption: item.caption ?? null,
        exists: false,
        size_bytes: null,
        mtime_ms: null,
        mime_type: mimeFor(item.path),
        kind: kindFor(item.path),
        raw_url: null,
        download_url: null
      };
    }
  }

  function createMediaView(root: string, rawItems: MediaItemInput[], title?: string) {
    if (isProjectlessDirectory(root)) throw Error("PROJECTLESS_NOT_BROWSABLE");
    if (!rawItems.length || rawItems.length > 12) throw Error("invalid_items");
    const stored: StoredItem[] = rawItems.map(item => {
      const normalized = parts(item.path.trim()).join("/");
      const { fd } = openRegularFile(root, normalized, MAX_STREAM_BYTES);
      fs.closeSync(fd);
      const caption = item.caption?.trim().slice(0, 500) || undefined;
      return caption ? { path: normalized, caption } : { path: normalized };
    });
    const cleanTitle = title?.trim().slice(0, 200) || null;
    let id = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      id = generateBase62Id();
      try {
        db.prepare("INSERT INTO media_views VALUES(?,?,?,?,?)").run(id, root, cleanTitle, JSON.stringify(stored), Date.now());
        break;
      } catch (err) {
        if (attempt === 4) throw err;
      }
    }
    const view_url = `${base}/v/${id}`;
    const items = stored.map((it, idx) => inspectItem(root, id, idx, it));
    return {
      view_id: id,
      view_url,
      canvas_html: buildCanvasHtml(view_url, cleanTitle ?? path.basename(stored[0].path)),
      usage_hint: "view_url 为预览页链接，items[].raw_url 为可用时的原件链接，canvas_html 为 Canvas 可渲染的单文件 HTML。",
      items
    };
  }

  function previewAttachments(root: string, text: string, defaultTitle?: string) {
    if (isProjectlessDirectory(root)) return undefined;
    const items: MediaItemInput[] = [];
    const skipped: { path: string; skipped_reason: string }[] = [];
    const seen = new Set<string>();
    for (const match of text.matchAll(/^\[\[PREVIEW_FILE:\s*([^\r\n\]]+?)\]\]\s*$/gm)) {
      const raw = match[1].trim();
      const sep = raw.indexOf("|");
      const filePart = (sep >= 0 ? raw.slice(0, sep) : raw).trim();
      const caption = sep >= 0 ? raw.slice(sep + 1).trim().slice(0, 500) : undefined;
      if (!filePart) continue;
      if (items.length >= 8) {
        if (skipped.length < 10) skipped.push({ path: filePart, skipped_reason: "budget_exceeded" });
        continue;
      }
      try {
        const normalized = resolveAttachmentPath(root, filePart);
        const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
        if (seen.has(key)) continue;
        const { fd } = openRegularFile(root, normalized, MAX_STREAM_BYTES);
        fs.closeSync(fd);
        seen.add(key);
        items.push(caption ? { path: normalized, caption } : { path: normalized });
      } catch (err) {
        if (skipped.length < 10) skipped.push({ path: filePart, skipped_reason: fileError(err) });
      }
    }
    if (!items.length) return skipped.length ? { skipped } : undefined;
    try {
      return { preview: createMediaView(root, items, defaultTitle), ...(skipped.length ? { skipped } : {}) };
    } catch (err) {
      if (skipped.length < 10) skipped.push({ path: items[0].path, skipped_reason: fileError(err) });
      return { skipped };
    }
  }

  function createUploadTicket(root: string, opts: { filename?: string; target_path?: string; overwrite?: boolean; max_bytes?: number }) {
    if (isProjectlessDirectory(root)) throw Error("PROJECTLESS_NOT_BROWSABLE");
    db.prepare("DELETE FROM upload_tickets WHERE expires_at<=?").run(nowSec());
    let relPath: string;
    let isInbox: boolean;
    let overwrite: boolean;
    if (opts.target_path) {
      const segs = parts(opts.target_path.trim());
      relPath = segs.join("/");
      isInbox = false;
      overwrite = opts.overwrite ?? false;
    } else if (opts.filename) {
      const segs = parts(opts.filename.trim());
      if (segs.length !== 1) throw Error("invalid_path");
      relPath = ".ai-handoff/uploads/" + segs[0];
      isInbox = true;
      overwrite = opts.overwrite ?? true;
    } else {
      throw Error("invalid_path");
    }
    assertUploadPathAllowed(relPath);
    const segs = parts(relPath);
    const leaf = segs.pop()!;
    const parent = ensureSafeParentDir(root, segs, false);
    if (!overwrite && fs.existsSync(path.join(parent, leaf))) throw Error("already_exists");
    const maxBytes = Math.min(Math.max(1, opts.max_bytes ?? MAX_UPLOAD_BYTES), MAX_UPLOAD_BYTES);
    const token = randomBytes(24).toString("base64url");
    db.prepare("INSERT INTO upload_tickets VALUES(?,?,?,?,?,?,?)").run(
      sha256Hex(token), root, relPath, isInbox ? 1 : 0, overwrite ? 1 : 0, maxBytes, nowSec() + UPLOAD_TTL_SEC
    );
    const upload_url = `${base}/u/${token}`;
    return {
      upload_url,
      target_path: relPath,
      overwrite,
      max_bytes: maxBytes,
      expires_in_seconds: UPLOAD_TTL_SEC,
      curl_put_command: `curl -fsSL -T "<local_file>" "${upload_url}"`
    };
  }

  function clearViews(): number {
    const res = db.prepare("DELETE FROM media_views").run();
    return Number(res.changes);
  }

  app.get("/v/:id", (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    const row = VIEW_ID_RE.test(id)
      ? (db.prepare("SELECT * FROM media_views WHERE id=?").get(id) as ViewRow | undefined)
      : undefined;
    if (!row || !exposedDirectory(row.root) || isProjectlessDirectory(row.root)) {
      if (!checkMissBudget(res)) return;
      res.set("Cache-Control", "private, no-store").status(404).type("text/plain").send("View not found");
      return;
    }
    const stored = JSON.parse(row.items_json) as StoredItem[];
    const items = stored.map((it, idx) => {
      const info = inspectItem(row.root, row.id, idx, it);
      return info.exists
        ? { ...info, raw_url: `/f/${row.id}/${idx}`, download_url: `/f/${row.id}/${idx}?download=1` }
        : info;
    });
    const viewTitle = row.title ?? (stored[0] ? path.basename(stored[0].path) : "Codex 预览");
    res.set({
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors *",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "Cache-Control": "private, no-store"
    });
    const existingCount = items.filter(it => it.exists).length;
    res.type("html").send(renderViewerHtml(
      { view_id: row.id, view_url: `${base}/v/${row.id}`, zip_url: existingCount >= 2 ? `/z/${row.id}` : null, title: row.title, items },
      viewTitle,
      getAsset("viewer.css")?.version ?? null,
      getAsset("viewer.js")?.version ?? null
    ));
  });

  app.get("/z/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    const row = VIEW_ID_RE.test(id)
      ? (db.prepare("SELECT * FROM media_views WHERE id=?").get(id) as ViewRow | undefined)
      : undefined;
    if (!row || !exposedDirectory(row.root) || isProjectlessDirectory(row.root)) {
      if (!checkMissBudget(res)) return;
      res.set("Cache-Control", "private, no-store").status(404).json({ error: "not_found" });
      return;
    }
    const stored = JSON.parse(row.items_json) as StoredItem[];
    const opened: { fd: number; size: number; crc: number; nameBuf: Buffer }[] = [];
    const usedNames = new Set<string>();
    let totalBytes = 0;
    try {
      for (let i = 0; i < stored.length; i++) {
        try {
          const file = openRegularFile(row.root, stored[i].path, MAX_ZIP_BYTES);
          if (totalBytes + file.stat.size > MAX_ZIP_BYTES) {
            fs.closeSync(file.fd);
            throw Error("zip_too_large");
          }
          totalBytes += file.stat.size;
          const baseName = path.basename(stored[i].path) || `file-${i + 1}`;
          let entryName = baseName;
          let suffix = 2;
          while (usedNames.has(entryName.toLowerCase())) {
            const ext = path.extname(baseName);
            const stem = ext ? baseName.slice(0, -ext.length) : baseName;
            entryName = `${stem}-${suffix++}${ext}`;
          }
          usedNames.add(entryName.toLowerCase());
          const crc = crc32Fd(file.fd, file.stat.size);
          opened.push({ fd: file.fd, size: file.stat.size, crc, nameBuf: Buffer.from(entryName, "utf8") });
        } catch (err) {
          if (err instanceof Error && err.message === "zip_too_large") throw err;
        }
      }
      if (!opened.length) {
        res.set("Cache-Control", "private, no-store").status(404).json({ error: "not_found" });
        return;
      }
      const zipBase = (row.title || row.id).replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) || row.id;
      res.set({
        "Content-Type": "application/zip",
        "Content-Disposition": contentDisposition("attachment", `${zipBase}.zip`),
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex, nofollow",
        "Cache-Control": "private, no-store"
      });
      let offset = 0;
      const centrals: Buffer[] = [];
      const buf = Buffer.allocUnsafe(65536);
      for (const entry of opened) {
        const local = zipLocalHeader(entry.nameBuf, entry.crc, entry.size);
        centrals.push(zipCentralHeader(entry.nameBuf, entry.crc, entry.size, offset));
        res.write(local);
        offset += local.length;
        let pos = 0;
        while (pos < entry.size) {
          const n = fs.readSync(entry.fd, buf, 0, Math.min(buf.length, entry.size - pos), pos);
          if (!n) break;
          const ok = res.write(buf.subarray(0, n));
          pos += n;
          offset += n;
          if (!ok) await new Promise<void>(resolve => res.once("drain", resolve));
        }
      }
      const cdBuf = Buffer.concat(centrals);
      res.write(cdBuf);
      res.end(zipEocd(opened.length, cdBuf.length, offset));
    } catch (err) {
      const code = err instanceof Error && err.message === "zip_too_large" ? "file_too_large" : "zip_failed";
      if (!res.headersSent) res.set("Cache-Control", "private, no-store").status(code === "file_too_large" ? 413 : 500).json({ error: code });
      else res.destroy();
    } finally {
      for (const entry of opened) {
        try { fs.closeSync(entry.fd); } catch { /* ignore */ }
      }
    }
  });

  app.get("/f/:id/:idx", (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    const idxRaw = String(req.params.idx ?? "");
    const idx = /^\d{1,3}$/.test(idxRaw) ? Number(idxRaw) : -1;
    const row = VIEW_ID_RE.test(id) && idx >= 0
      ? (db.prepare("SELECT * FROM media_views WHERE id=?").get(id) as ViewRow | undefined)
      : undefined;
    if (!row || !exposedDirectory(row.root) || isProjectlessDirectory(row.root)) {
      if (!checkMissBudget(res)) return;
      res.set("Cache-Control", "private, no-store").status(404).json({ error: "not_found" });
      return;
    }
    const stored = JSON.parse(row.items_json) as StoredItem[];
    const item = stored[idx];
    if (!item) {
      if (!checkMissBudget(res)) return;
      res.set("Cache-Control", "private, no-store").status(404).json({ error: "not_found" });
      return;
    }
    let opened: { fd: number; stat: fs.Stats; real: string };
    try {
      opened = openRegularFile(row.root, item.path, MAX_STREAM_BYTES);
    } catch {
      res.set("Cache-Control", "private, no-store").status(404).json({ error: "not_found" });
      return;
    }
    const { fd, stat } = opened;
    let closed = false;
    const closeFd = () => {
      if (closed) return;
      closed = true;
      try { fs.closeSync(fd); } catch { /* ignore */ }
    };
    const etag = `"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
    const download = req.query.download === "1";
    res.set({
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors *",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=0, must-revalidate, no-transform",
      "ETag": etag,
      "Content-Type": mimeFor(item.path),
      "Content-Disposition": contentDisposition(download ? "attachment" : "inline", path.basename(item.path))
    });
    if (req.headers["if-none-match"] === etag && !req.headers.range) {
      closeFd();
      res.status(304).end();
      return;
    }
    const range = parseRange(req.headers.range, stat.size);
    if (range === "invalid") {
      closeFd();
      res.set("Content-Range", `bytes */${stat.size}`);
      res.status(416).end();
      return;
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : Math.max(0, stat.size - 1);
    const length = stat.size === 0 ? 0 : end - start + 1;
    if (range) {
      res.status(206);
      res.set("Content-Range", `bytes ${start}-${end}/${stat.size}`);
    } else {
      res.status(200);
    }
    res.set("Content-Length", String(length));
    if (req.method === "HEAD" || length === 0) {
      closeFd();
      res.end();
      return;
    }
    closed = true; // ownership transferred to ReadStream (autoClose: true)
    const stream = fs.createReadStream("", { fd, start, end, autoClose: true });
    res.on("close", () => stream.destroy());
    stream.on("error", () => { if (!res.headersSent) res.status(500).end(); else res.destroy(); });
    stream.pipe(res);
  });

  const handleUpload = async (req: Request, res: Response) => {
    const token = String(req.params.token ?? "");
    if (!/^[\w-]{16,128}$/.test(token)) {
      if (!checkMissBudget(res)) return;
      res.status(404).json({ error: "invalid_ticket" });
      return;
    }
    const t = nowSec();
    db.prepare("DELETE FROM upload_tickets WHERE expires_at<=?").run(t);
    const ticket = db.prepare("DELETE FROM upload_tickets WHERE hash=? AND expires_at>? RETURNING *")
      .get(sha256Hex(token), t) as TicketRow | undefined;
    if (!ticket) {
      if (!checkMissBudget(res)) return;
      res.status(404).json({ error: "invalid_ticket" });
      return;
    }
    const controller = new AbortController();
    req.on("aborted", () => controller.abort());
    let tmpFile: string | undefined;
    try {
      const result = await jobs.mutate(controller.signal, async () => {
        if (!exposedDirectory(ticket.root) || isProjectlessDirectory(ticket.root)) throw Error("REPO_UNAVAILABLE");
        jobs.assertFree(ticket.root);
        assertUploadPathAllowed(ticket.rel_path);
        const segs = parts(ticket.rel_path);
        const leaf = segs.pop()!;
        const parentDir = ensureSafeParentDir(ticket.root, segs, true);
        tmpFile = path.join(parentDir, "." + randomUUID() + ".upload.tmp");
        const contentType = req.headers["content-type"] ?? "";
        const mpMatch = /^multipart\/form-data\b[^;]*;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
        const uploaded = mpMatch
          ? await writeSingleMultipartStream(req, mpMatch[1] ?? mpMatch[2], tmpFile, ticket.max_bytes)
          : await writeRawStream(req, tmpFile, ticket.max_bytes);
        // Re-verify all invariants synchronously right before final atomic commit
        jobs.assertMutable();
        if (!exposedDirectory(ticket.root) || isProjectlessDirectory(ticket.root)) throw Error("REPO_UNAVAILABLE");
        jobs.assertFree(ticket.root);
        assertUploadPathAllowed(ticket.rel_path);
        const finalParent = ensureSafeParentDir(ticket.root, segs, false);
        const dest = path.join(finalParent, leaf);
        if (ticket.overwrite) fs.renameSync(tmpFile, dest);
        else fs.linkSync(tmpFile, dest);
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        tmpFile = undefined;
        return { saved_path: ticket.rel_path, size_bytes: uploaded.size, sha256: uploaded.sha256 };
      });
      res.status(200).json(result);
    } catch (err) {
      if (tmpFile && fs.existsSync(tmpFile)) {
        try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
      }
      const code = err instanceof Error && /^[A-Za-z_]+$/.test(err.message) ? err.message : fileError(err);
      const status = code === "file_too_large" ? 413
        : code === "already_exists" || code === "REPO_BUSY" ? 409
        : code === "SERVER_RESTARTING" ? 503
        : code === "invalid_multipart" || code === "use_put_or_single_file_multipart" ? 400
        : 403;
      if (!res.headersSent) res.status(status).json({ error: code, running_writers: err instanceof RepoBusyError ? err.running_writers : undefined });
    }
  };

  app.put("/u/:token", handleUpload);
  app.post("/u/:token", handleUpload);

  return { createMediaView, previewAttachments, createUploadTicket, clearViews };
}
