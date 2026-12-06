# Codex Remote MCP v0.6.0 架构设计稿

本文档定义 `codex-remote-mcp` `v0.6.0` 的完整架构方案，聚焦解决两大核心痛点：
1. **打通多模态流转**：支持图片、PDF、音视频、CSV/Markdown 及 Office 文档在 Gemini Chat 模式与 Task 模式下的自由预览、原生读取与双向回传。
2. **协作机制减负与本地 Harness 适配**：通过三态运行模型（`chat` / `task` / `local`）与本地 `stdio` 直连通道，消除 Gemini 网页端规则对 Antigravity 等本地编程 Agent 的臃肿束缚。

---

## 一、三态运行模型（Runtime Mode）

所有上游客户端在首次调用 `codex_start(include_rules=true, mode=...)` 时声明当前运行环境：

| 模式 | 典型宿主 | 判定条件 | 服务端协作定位 |
|---|---|---|---|
| `chat` | Gemini Chat（网页/App） | 无 Shell/终端执行工具 | 本地文件代理 + 托管预览面 + Codex 调度桥 |
| `task` | Gemini Task（云端 Linux VM） | 有终端工具，但运行在云端隔离容器（不可直读宿主机路径） | 文件拉取/回传通道 + 托管预览面 + Codex 调度桥 |
| `local` | Antigravity / Cursor / Claude Code | 有本地文件与终端工具，且直接运行在本地工作区 | 纯粹的异构双模型协作桥（独立 Review、委派执行、桌面线程同步） |

- **顶层引导（`src/mcp.ts`）**：移除强制为 Gemini 聊天标题加 `[Codex]` 前缀的要求；改为中立的一句话三态自检指引。
- **双接入通道**：
  - **远程 `/mcp/v1`**（OAuth 2.1）：保留完整 15 个工具（供 Gemini Chat/Task 以及已授权的远程客户端使用；`mode` 仅选择当次返回的规则，权限继续由每次请求的 OAuth `fullGrant` 决定）。
  - **本地直连（私有命名管道 / Unix Socket + `node dist/cli-mcp-local.js`）**：挂载在 `publishInstance()` 已有的私有控制通道（`cloudflared` 物理不可达），校验完整 `instance.token`，与常驻桥接共享同一 `Jobs` 实例与写锁；免 OAuth、免隧道，默认锁定 `mode="local"`，并在注册阶段排除 5 个 `repo_*` 工具（仅留 10 个核心 Codex 协同工具）。

---

## 二、持久动态多媒体预览引擎（`src/media.ts` + `assets/viewer.*`）

### 1. SQLite 数据模型（复用现有 `oauth.sqlite`）

```sql
CREATE TABLE IF NOT EXISTS media_views (
  id TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  title TEXT,
  items_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS upload_tickets (
  hash TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  is_inbox INTEGER NOT NULL,
  overwrite INTEGER NOT NULL,
  max_bytes INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
```

- **不拷贝原文件，仅存装配清单**：`media_views` 默认永久保留，只要本机服务在线且文件仍在原路径，历史对话中的预览链接始终可读；支持通过 `npm run ctl -- clear-views` 手动清空。
- **12 位 Base62 短码**：采用无偏拒绝采样生成 12 位 `0-9A-Za-z` 随机 ID（约 `71.4 bits` 熵，无连字符/下划线，避免大模型复述截断）。仅对无效/未命中请求施加每分钟 60 次的 `429` 限流，不限制合法视图和 Range 分片拉取。

### 2. HTTP 数据面三路由（挂载于 `express.json` 之前）

1. **`GET /v/:id` — 服务端托管万能预览页**
   - 实时校验 `exposedDirectory(row.root) && !isProjectlessDirectory(row.root)` 与每项文件的 `checkedFile` / `permitted` / 常规文件（`nlink === 1`）状态。
   - **缺失优雅降级**：若某文件已被移动或删除，不返回 404 白屏，而是将该项标记 `exists: false`，保留原相对路径与 AI 传入的 `caption` 说明文字，在前端渲染友好占位卡片。
   - 安全响应头：
     - `Content-Security-Policy: default-src 'none'; script-src 'self'; worker-src 'self' blob:; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; frame-ancestors *`
     - `Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow`、`Cache-Control: private, no-store`
     - 视图 JSON 经 `\u003c` / `\u003e` / `\u0026` 转义后嵌入 `<script type="application/json" id="view-data">`。
2. **`GET` / `HEAD /f/:id/:idx` — 原始文件流通道**
   - 先打开并校验 `fd`（防止 TOCTOU 替换软链/硬链/敏感文件），再以 `fs.createReadStream("", { fd, start, end, autoClose: true })` 直接输出。
   - 原生支持 `Accept-Ranges: bytes`（`206 Partial Content` 与 `416 Range Not Satisfiable`）、`ETag`、`Cache-Control: private, max-age=0, must-revalidate, no-transform`。
   - 支持 `?download=1` 输出 RFC-5987 `Content-Disposition: attachment; filename*=UTF-8''...`。
   - 防 SVG/HTML 同源 XSS：`Content-Security-Policy: sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors *` + `X-Content-Type-Options: nosniff`。
3. **`PUT /u/:token`（兼容单文件 `POST multipart/form-data`）— 一次性预授权回传通道**
   - 原子消费票据：`DELETE FROM upload_tickets WHERE hash=? AND expires_at>? RETURNING *`。
   - 校验 `jobs.assertMutable()`、`exposedDirectory`、`jobs.assertFree(root)`，校验目标父目录无符号链接。
   - 流式写入 `.tmp` 临时文件并实时计数（超 `max_bytes` 立即熔断删除并返回 `413`）与计算 SHA-256；提交时按 `overwrite` 走 `renameSync` 或 `linkSync`（已存在返回 `409`）。

### 3. 万能预览页 UI（`850px–1280px` Canvas 第一适配优先级）

- **布局**：深色中性画布（`#14161a`），顶部紧凑 `44px` 单行工具栏（标题、多文件胶囊 Tab、格式专属控制、下载原件、新标签页全屏打开），底部/卡片头按需显示 AI 动态传入的 `caption` 说明文字。
- **格式支持**：
  - **图片**：适应视口、滚轮缩放与拖拽、棋盘格透明底切换；包含 2 张有效图片时提供**滑块对比 / 并排对比**模式。
  - **PDF**：同源静态托管 `pdfjs-dist`（`build/pdf.min.mjs`、`build/pdf.worker.min.mjs`、`cmaps/`、`standard_fonts/`），按需动态加载 + `IntersectionObserver` 虚拟化逐页渲染，兼容桌面沙箱与手机 App WebView。
  - **音视频**：原生 `<video controls playsinline>` / `<audio controls>` 对接 Range 流。
  - **CSV / TSV**：拉取前 512 KB 做 RFC-4180 解析与可筛选表格预览。
  - **Markdown / Text / JSON**：拉取前 256 KB 做 XSS 安全 DOM 渲染。
  - **Office / 压缩包等其他文件**（`docx/xlsx/pptx/zip` 等）：元信息卡片（格式图标、文件名、体积、修改时间、`caption`）+ 下载按钮。
  - **缺失文件**：占位图标 + 原路径 + 历史 `caption` 保留。

---

## 三、MCP 工具扩展与自动挂载

1. **新增 `repo_preview`（远程模式暴露，`readOnlyHint: true`）**
   - 输入：`repo?`、`title?`、`items: [{ path, caption? }]`（1..12 项）。
   - 输出：`{ view_id, view_url, canvas_html, items: [{ index, path, caption, exists, size_bytes, mime_type, raw_url, download_url }] }`。
   - `canvas_html` 为服务端预拼好的 6 行极简 `<iframe>` 完整 HTML，模型无需手写前端代码。
2. **新增 `repo_upload_url`（远程模式暴露，`fullGrant` 必需，`readOnlyHint: true`）**
   - 输入：`repo?`、`filename?`（省略 `target_path` 时默认落入 `.ai-handoff/uploads/<filename>`，`overwrite` 默认 `true`）、`target_path?`（显式项目相对路径，`overwrite` 默认 `false`）、`overwrite?`、`max_bytes?`（上限 `100 MiB`）。
   - 额外拦截可执行/脚本后缀（`.exe .dll .so .dylib .msi .bat .cmd .com .scr .pif .vbs .vbe .ps1 .psm1 .sh .bash .zsh .reg .lnk .hta`）。
   - 输出：`{ upload_url, target_path, overwrite, max_bytes, expires_in_seconds: 900, curl_put_command }`。
3. **任务结果自动挂载 `[[PREVIEW_FILE: relative/path | optional caption]]`**
   - 扩展 `src/app-server-client.ts` 提示词与 `src/jobs.ts` 完成回调：Codex 输出中声明的多媒体文件（最多 8 个）自动聚合成持久视图，随 `codex_get_result`（首页 `offset === 0`）返回 `shared_preview`。
4. **跨项目会话检索下沉（`codex_get_project`）**
   - 新增可选 `query` 参数（对接 `ThreadListParams.searchTerm` + 标题回退过滤），传 `query` 时允许省略 `repo` 跨全部开放项目检索会话，从而彻底删除规则中 600 字的手拼 `sqlite3`/`rg` 命令行咒语。

---

## 四、规则切片重构（`config/gemini-instructions.md`）

- 保持单一热加载文件 `config/gemini-instructions.md`（与现有测试夹具 100% 兼容）：未标记内容为共享 `core`，使用 `<!-- @mode: chat -->` / `<!-- @mode: task -->` / `<!-- @mode: local -->` / `<!-- @mode: end -->` 按 `codex_start(mode)` 动态切片。
- **`core` 保留体验亮点**：`[本回答已经与codex合作review]` 评审开头标识、`[Gem]` / `[Gem][Fork]` 线程命名约定、两类评审吸收框架与核心安全/轮询契约。
- **Task 双轨展示边界**：单体静态图片、PDF、Office、中小型音视频（`≤ 25 MB`）优先拉入 VM 走原生气泡/卡片；超大文件（`> 25 MB`）、多图滑块/并排对比、带动态图注的多文件图集走 `canvas_html` 托管预览页。
- **`local` 极简切片**：明确宿主自有本地工具优先，仅将本桥用于独立第二视角评审、委派执行与 Codex 桌面端会话同步。
