# 进阶配置、工具一览与安全说明

本文档收纳 `codex-remote-mcp` 的运行环境细则、配置与生效机制、工具清单及安全架构说明。常规上手请先查看 [README.md](../README.md)。

---

## 一、本地运行环境细则

- **操作系统**：支持 **Windows** 与 **macOS**（统一 Node.js 运维入口，也兼容 Linux 回退路径）。
- **Node.js**：需要 **Node 22.16+**（使用内置 `node:sqlite`）。
- **默认端口**：本地回环默认监听 `127.0.0.1:9088`。新部署时，部署引导从 `9088` 开始探测，端口被占用则自动 `+1` 递增直到找到首个空闲端口，并将选定端口写入 `.env` 的 `PORT`。
- **独立安装的 Codex CLI（关键）**：必须安装并登录独立的 `@openai/codex` CLI（例如通过 npm 全局安装），并确保处于当前桌面登录用户下运行。
  - **Windows 特别注意**：不要指向 Codex 桌面客户端自带的内置 `codex.exe`（后台只读可通，但执行写文件沙箱时可能报 `app runtime provisioning service is unavailable`）；若配置开机自启，计划任务必须使用**当前桌面登录账户**，禁止使用 `SYSTEM` 账户（会读错 `CODEX_HOME`）。
  - **会话同步**：独立 CLI 与 Codex 桌面客户端共用当前用户的 `CODEX_HOME`，通过 Gemini 创建的持久线程会同步出现在桌面侧边栏中（默认带 `[Gem]` 或 `[Gem][Fork]` 前缀）。

---

## 二、配置文件与生效方式

### 1. 个性化配置文件
- **模型档位**：Git 追踪的 [config/profiles.default.json](../config/profiles.default.json) 提供 `default`、`coding`、`probe`、`review`、`deep_review` 五个档位。默认策略随版本演进。可选的 `config/profiles.json` 仅保存本地差异。
- **`config/repos.json`**（本地忽略）：使用 `{"mode":"all","repos":{}}` 从 `CODEX_HOME`（默认 `~/.codex`）中最新编号的 Codex App SQLite 自动发现项目，包含 WAL 中的已提交增删。每个项目只取首个有效绝对根路径。同路径保留手动条目及其简称、备注，并吸纳尚未占用的 App 项目名。SQLite 不可用时仅使用手动条目，报告 `CODEX_PROJECTS_UNAVAILABLE`。
- **访问与默认项目**：`allowlist` 仅使用 `repos` 中的手动条目，旧扁平格式也按白名单模式读取。`.env` 中的 `DEFAULT_REPO` 可指定名称或简称。未设置时优先在手动条目中选「通用」或第一项，无手动条目时才从自动发现列表选择。
- **无项目会话**：`all` 模式可用 `repo: "无项目"`（或 `projectless`）查看最近会话和历史、续接、重命名或分叉。提供已有 `thread_id` 时也可省略 `repo` 续接。会话目录须为 `CODEX_HOME/config.toml` 中 `[desktop].projectlessWorkspaceRoot`（默认 `~/Documents/Codex`）的真实子目录。该入口不出现在仓库列表，不支持文件工具、新建会话或 `full_access`。只有能确认桌面权限仍符合隔离要求时才提交队列。
- **项目 CLI**：`npm run repo -- list` 查看当前配置与生效目录，`npm run repo -- mode` 查看模式，`npm run repo -- mode all` 或 `npm run repo -- mode allowlist` 切换。用 `add` / `remove` 编辑手动条目。
- **Windows WSL**：`wsl$`、`wsl.localhost` 和 Windows 命名空间路径在项目匹配时统一处理。项目列表和最近会话查询不会主动启动 WSL。访问项目时可按需唤醒发行版，仍不可达时返回 `REPO_UNAVAILABLE`。
- **`config/gemini-instructions.md`**（Git 追踪）：系统前置协作规则，随版本自动更新。
- **`config/user-instructions.md`**（本地忽略）：个人自定义协作规则，可从 [config/user-instructions.example.md](../config/user-instructions.example.md) 复制并按需编辑。服务会在系统规则后自动拼接个人规则，合并上限为 10,000 字符。
- **`ALLOW_FULL_ACCESS_REPOS`**（`.env` 可选项）：允许按需开启全权限执行的项目白名单，支持用英文或中文逗号分隔项目名或别名，空值禁用，`all` 模式不会自动授予全权限。续接任务按线程实际目录校验。

#### 局部覆写模型档位

例如只提高编码推理强度，同时为探查档位指定模型与候选顺序，可创建 `config/profiles.json` 并写入以下内容。

```json
{
  "coding": { "reasoningEffort": "high" },
  "probe": {
    "model": "gpt-6.1-terra",
    "fallbacks": [
      { "model": "gpt-6.3-astra", "reasoningEffort": "medium" }
    ]
  }
}
```

各档位逐字段继承，`fallbacks` 整组替换，空数组清除该档位的候选。自定义新档位须提供 `model` 和 `reasoningEffort`（`low`、`medium`、`high` 或 `xhigh`）。删除覆写文件或写入 `{}` 即恢复默认。空文件、损坏的 JSON、非法字段和读取错误会报错。

正式启动时，若旧配置为全部五个内置档位都指定了 `model`，整个文件会移至 `config/profiles.json.bak`。已有备份时使用 `config/profiles.json.<timestamp>.bak`，需要保留的差异和额外档位可从备份复制回局部覆写。部分覆写保持原样，预检不会执行归档。

桥接缓存 `model/list` 目录 10 分钟。首选模型按 ID 或模型名匹配，必要时降低强度或使用该模型默认强度，再按顺序尝试候选与可见默认模型。图片任务要求支持图片输入。显式指定的模型或强度不会被自动替换。查询暂时失败时沿用配置，目录非空且没有兼容模型时返回 `NO_COMPATIBLE_MODEL`。

#### Release 更新

`.env` 中的 `UPDATE_NOTIFY_ENABLED=true` 与 `AUTO_UPDATE_ENABLED=true` 分别控制更新提醒和自动更新。省略时均开启，只有 `false`、`0`、`no`、`off`（忽略大小写）会关闭对应功能。两者均关闭后不访问远端。开启任一项时，桥接就绪后异步检查一次，此后每 6 小时检查一次 [GitHub 最新 Release 的 release-manifest.json](https://github.com/pernalin9/codex-remote-mcp/releases/latest/download/release-manifest.json)。可信的 HTTPS 镜像可通过 `UPDATE_MANIFEST_URL` 指定。支持 ETag。优先使用环境变量代理，其次使用 Windows 或 macOS 系统代理，遵循绕过名单。代理失败立即直连，每条链路限时 15 秒；无代理时只直连一次。

每轮失败后依次等待 30 秒、30 秒、5 分钟，第四轮仍失败则结束本次探测。没有缓存清单时，`codex_start` 可在后台补拉，已有探测或重试时不重复发起，补拉及整轮失败后冷却 5 分钟。日志仅记录通道、脱敏错误摘要、轮次和重试安排。

当新版本的 `schemaVersion` 不高于本地且 `requiresMigration=false` 时，自动更新会等到任务和写操作结束。若本地仓库存在未提交改动、自定义分支或无法快进合并的提交，自动更新会自动暂停并在 `codex_start.notices` 提示 `UPDATE_PAUSED_LOCAL_CHANGES`（受 `.gitignore` 忽略的 `.env`、`config/user-instructions.md`、`config/profiles.json`、`config/repos.json` 不影响自动更新）。工具参数变化、迁移、关闭自动更新或本地条件阻止更新时，开启提醒的用户会在 `codex_start.notices` 收到消息（本地直连模式提示刷新/重连 MCP 客户端，纯迁移版本不提示 Sync schema）。回复「更新」会调用 `codex_restart_server(scope="update")`。默认繁忙时返回 `busy`，`force=true` 会中止在途任务。结果含 `status`、`from_version`、`to_version`、`requires_schema_sync`（仅在 `status="restarting"` 且 Schema 升级时为 `true`）与 `message`。

更新需要干净的 Git 工作区和可快进的本地分支。请确保 `origin` 指向可信仓库，更新会执行目标版本的项目构建脚本。锁文件哈希改变时才安装依赖。构建和隔离预检通过后桥接自动重启，失败时先复核分支与工作区未被同期修改再回滚并重新构建旧版本（若检测到同期改动则返回 `ROLLBACK_SKIPPED` 交由人工处理）。发布时将与版本和标签一致的根目录 `release-manifest.json` 作为同名附件上传到 GitHub Release。

### 2. 热加载、重启、Sync Schema 与 OAuth 续期
- **热加载**：修改 `config/gemini-instructions.md`、`config/user-instructions.md`、`config/repos.json`、`config/profiles.default.json`、`config/profiles.json` **无需重启、无需重连**，在 Gemini 聊天里重新触发一次 `codex_start` 即可生效。
- **重启服务**：修改 `.env` 或升级桥接代码后，执行 `npm run ctl -- restart` 生效。
- **同步工具参数**：升级桥接并新增或修改工具参数后，在 Gemini Developer Mode 的 **Tool Schemas** 中点击 **Sync schema** 即可。
- **OAuth 自动续期**：Gemini 保留有效的 OAuth 刷新令牌时可自动续期，关闭再打开应用可沿用原授权；仅在解除账户关联或移除应用后重新连接时，才需要通过 `npm run ctl -- copy-code <连接编号>` 重新获取一次性短码。

---

## 三、公网入口进阶注意事项

- **Cloudflare Named Tunnel**：若遇请求被拦截，免费版普通 Bot Fight Mode 无法通过 WAF Skip 按路径跳过，请先检查 Cloudflare 控制台的 **Security → Events** 再按实际套餐处理。如本机开启 Clash / Mihomo TUN 模式导致隧道异常，详见 [VERSION_MANUAL.md](../VERSION_MANUAL.md)。
- **Tailscale Funnel**：需留意 Tailscale Funnel 的外网端口限制以及 macOS 客户端变体要求。
- **自有 VPS / 反向代理 / frp**：将标准 HTTPS 流量反代至本机回环地址 `127.0.0.1:<PORT>` 即可。

---

## 四、文件与多模态边界

- **多模态展示与双向流转（v0.6.0+）**：远程模式提供 `repo_preview`（生成 12 位短码持久动态预览页 `/v/:id` 与 Range 原始流 `/f/:id/:idx`，支持图片缩放/双图对比、内置 `pdfjs-dist` PDF 渲染、音视频播放、CSV/Markdown 预览、Office 下载卡与文件缺失占位降级）及 `repo_upload_url`（15 分钟一次性预授权 `PUT` / 单文件 `multipart` 回传通道，默认落 `.ai-handoff/uploads/`，显式路径默认 `overwrite=false` 并拦截可执行后缀）。Codex 回复中声明 `[[PREVIEW_FILE: relative/path | 说明]]` 会随任务结果自动生成预览（解析失败或超上限时在 `skipped_previews` 返回原因）。
- **本地直连精简模式（Antigravity 等本地 Harness）**：通过 `node dist/cli-mcp-local.js` 经私有命名管道/Unix Socket 直连运行中的桥接进程（免 OAuth、免公网隧道），默认启用 `mode="local"` 且仅注册 8 个核心 Codex 协同工具，不暴露 5 个 `repo_*` 远程文件/媒体代理工具，同时关闭任务自动预览与远程标记后缀并恢复写工具真实的 `readOnlyHint: false`。若仅本地使用而不配置公网域名，`.env` 中 `PUBLIC_BASE_URL` 可填占位值 `https://local.invalid` 以通过启动校验。
  - **本地后台等待唤醒**：仅通过私有管道调用 `codex_start` 时会在 `runtime.ctl_script` 返回本机 `dist/cli-ctl.js` 绝对路径（公网 `/mcp/v1` 不暴露）。当任务返回 `status="running"` 时，支持后台命令完成自动唤醒的本地 Agent 可后台运行 `node "<ctl_script>" wait <job_id> [--timeout|-t <秒>]`（默认 `1800` 秒，范围 `1–3600`），经私有控制管道 `GET /jobs/:id/wait` 零轮询阻塞至终态后输出精简 JSON 摘要并退出以唤醒会话，再调用 `codex_get_result(job_id=..., wait_seconds=0)` 读取完整正文。
- **本地纯文本读取**：`repo_read_file` 仅读取纯文本（支持 UTF-8 与 UTF-16 BOM，自动拦截二进制/PDF 防止乱码灌上下文）；仓库内图片可通过 `local_images` 参数交由 Codex 本地识图。
- **目录浏览与续读**：`repo_list_files` 按层返回目录项，支持普通文件硬链接及 `Samples~` 等名称。`repo_read_file` 的 `truncated` 表示达到字符、响应字节或搜索命中上限。`has_more=true` 时可将 `next_start_line` 作为下一次的 `start_line`。按行读取尽量返回完整行，单行超出一页容量时只返回该行开头，游标指向下一行。
- **目录筛选**：默认跳过 `node_modules`、`dist`、`build`、`out`、`target`、`.next`、`coverage`、`__pycache__`、`generated`。用 `subdir="src/generated"` 可显式进入生成目录，`node_modules` 和敏感路径始终禁止列举。`exclude` 最多 20 项，按名称或仓库相对路径前缀排除，例如 `["vendor", "src/legacy/"]`。以上匹配均忽略大小写。
- **检索与附件**：单文件用 `repo_read_file(search_query=...)`（指定 `end_line` 时限定在 `[start_line, end_line]` 范围内搜索），不连续片段以独立的 `---` 行分隔。跨文件调用链用 `codex_review(ephemeral=true, profile="probe")`。`ATTACH_FILE` 与 `PREVIEW_FILE` 先按项目根目录解析。仅当路径不存在时尝试一层普通子目录，跳过敏感和默认排除目录。唯一命中时返回完整相对路径，重名时请显式指定子目录。
- **MCP 错误调用日志**：远程与本地通道的 `tools/call` 若发生参数校验失败、工具报错或同步任务失败，会在 `service-error.log` 记录脱敏单行 `MCP_TOOL_ERROR`（仅含通道、工具名、传入参数名列表与错误类型，不记录任何参数值或正文），可通过 `npm run ctl -- logs` 查看用于后续优化工具定义。
- **交接文件更新**：`repo_write_file` 接受完整 `content` 或顺序执行的 `edits: [{old_text, new_text}]`，最终文件最多 1 MiB。局部更新要求已有 UTF-8 文件、`overwrite=true`，且每项原文恰好命中一次。可传最近读取的 `sha256` 作为 `expected_sha256`，摘要冲突返回 `sha256_mismatch`，目标缺失返回 `not_found`。Codex 写任务运行期间仍可保存交接草稿。

---

## 五、工具能力一览（远程 13 个 / 本地直连 8 个）

| 工具 | 用途 |
|---|---|
| `codex_start` | 按 `mode` 加载规则、项目、档位和运行状态，可用 `repo` 限定最近会话，`include_rules=false` 省略规则。空别名和备注省略 |
| `codex_get_project` | 传 `repo` 查看项目与最近会话，传 `query` 搜索标题（省略 `repo` 时跨项目），传 `repo, thread_id` 读取历史（`view="outline"` 查轮次目录，`last_turns` 读最近正文） |
| `codex_thread` | 传 `repo, thread_id, title` 和 `action="rename"` 重命名。用 `action="fork"` 并传已完成的 `last_turn_id`，创建包含该轮的持久分支。标题最多 120 字符 |
| `codex_review` / `codex_execute` | 发起只读评审（支持 `ephemeral=true` 临时探针） / 仓库写任务；支持 `local_images` 本地识图与按需开启 `network_access`。已获授权的白名单项目可对单次执行传 `full_access=true` |
| `codex_get_result` | 传 `job_id` 轮询，正文用 `next_offset` 续读。省略 `job_id` 列出最近任务，可按 `repo`、`thread_id` 筛选，`limit` 默认 10，范围 1–30 |
| `codex_cancel_task` / `codex_restart_server` | 中止指定运行中任务 / 默认重置 Codex `app-server`。传 `scope="bridge"` 会排空任务并隔离预检，发送受理响应后才重启桥接并重载 `.env`。传 `scope="update"` 检查 Release 并执行原地升级 |
| `repo_list_files` / `repo_read_file` / `repo_write_file` | 仅远程暴露：安全枚举目录 / 按行或关键词读纯文本 / 在 `.ai-handoff/` 内原子写入交接文件 |
| `repo_preview` / `repo_upload_url` | 仅远程暴露：创建 12 位短码持久多媒体预览与原始流链接 / 签发 15 分钟一次性文件回传 URL |

`codex_review`、`codex_execute` 和按 ID 查询的 `codex_get_result` 默认等待 30 秒，`wait_seconds` 可设为 0–50，0 立即返回。提交和终态返回完整元数据。运行态轮询保留任务 ID、状态、阶段、耗时、最近活动时间及可用的步数和线程 ID。`latest_note` 只在内容变化时重发。取消用独立的 `codex_cancel_task(job_id=...)`。

仅 `codex_execute` 接受布尔参数 `allow_parallel`，默认 `false`。提交时及确定真实工作目录时都会检查同仓全部运行中的写任务，包括已授权并发的任务。冲突时返回 `error: "REPO_BUSY"` 和 `running_writers` 数组，每项为 `{job_id, thread_id, title, phase, elapsed_ms}`。线程未确定时 `thread_id` 为 `null`。标题最多 36 个字符，优先使用显式标题、分叉标题或已有线程名，缺省时取提示词首行摘要。若已分配任务 ID，失败结果也包含该数组。

收到写任务冲突后立即停止轮询，按协作规则询问用户。仅在明确同意后传 `allow_parallel=true`。该选项参与幂等校验，旧记录按默认值兼容。若先前请求已生成失败任务，改变参数时改用新幂等键。桥接会在正常发送或桌面队列投递前查询其他在途写任务，将摘要作为参考数据，提醒 Codex 核对工作区并停止直接冲突的操作。并发授权不解除同线程 `THREAD_BUSY`。`repo_upload_url` 和已签发链接的实际上传均检查全部写任务，遇 `REPO_BUSY` 同样返回摘要，实际上传返回 HTTP 409。等全部写任务结束后再申请链接。

普通文本续接默认启用桌面队列兜底。桥接先尝试正常续接，遇桌面写锁时可追加到已开放项目的原会话，沿用其模型、推理强度与权限，已有待处理消息也可继续排队。只有在可读的最新会话设置明确为只读而本次要求写入，或明确离线而本次要求联网时，才拒绝该次队列提交。指定模型或推理强度、带本地图片或启用全访问的请求跳过队列。需要严格固定本轮设置时传 `allow_queue=false`，受限只读 OAuth 客户端无法使用队列。建议续接时传稳定的 `idempotency_key`，按同一 `job_id` 查询进度。桥接按客户端消息 ID 查回原轮次，前 30 秒每 2 秒查一次，此后每 5 秒查一次，最多跟踪 30 分钟，重启后恢复跟踪。取消跟踪、超时或回执不明时，桌面仍可能执行。收到 `CHECK_ORIGINAL_THREAD` 时应核对原会话，收到 `QUEUE_NOT_SUBMITTED` 时可按任务类型分叉。

---

## 六、安全与隐私说明

- 服务仅监听回环地址 `127.0.0.1`，公网走 HTTPS 与 OAuth 2.1（PKCE）。本机控制通道为当前授权请求签发 8 位短码，最长有效五分钟，五次输错后需要重新生成，成功即作废。SQLite 仅保存令牌哈希。
- 桥接直接发起的轮次按评审或执行显式下发模型、推理强度和沙箱策略，沙箱默认断网，可按轮开启。桌面队列续接沿用桌面会话设置。
- 普通执行使用桥接数据目录下的 `sandbox-tmp`。启用 `full_access=true` 的执行以桥接进程账户权限运行，终端也具有该账户的网络权限。桥接直接发起的评审使用只读沙箱，完整授权连接可由 Auto Review 审批单条沙箱外操作，旧版只读连接禁用审批。
- 敏感路径（`.git`、`.env*`、私钥/证书、密码文件、`.codex/auth.json`）在目录枚举、文本读取、交接文件写入、附件展开与图片校验中均默认拦截。以 `.example`、`.sample`、`.template` 结尾的路径段仅豁免自身的敏感名称检查。例如 `.env.example`、`cert.pem.example` 可读，`.git/.env.example` 和 `.codex/auth.json` 仍被拦截。
