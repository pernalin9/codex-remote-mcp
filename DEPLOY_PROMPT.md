# 一键引导部署 Codex Remote MCP

推荐直接按 [README.md](README.md) 的「快速开始」，向本机 Codex 或你的本地编程 Agent（Antigravity、Claude Code、Cursor、DeepSeek Harness 等）发送一句话指令，由它自动克隆仓库并读取本文件引导部署；若你已自行克隆仓库，也可直接将下方整段 Prompt 复制发送给它。

---

```markdown
请帮我部署并配置 `codex-remote-mcp`（Gemini 网页端 / 本地编程 Agent 与本机 Codex 的协作桥）。

请按 **阶段零 → 阶段一 → 阶段二 → 阶段三** 引导我完成部署。

### 全局交互原则（全程严格遵守）
1. **极简对话，只说当前需要我决定或动手的事**：
   - 不要汇报已经通过的侦察项（如系统版本、Node 版本、端口探测过程、未发现的工具等）。
   - 不要预告后续阶段，不要复述之前已经确认过的设置，也不要要求我照抄固定长句回复。
2. **用人话表达，隐藏内部自检日志**：
   - 检查子域名未占用时直接说「该子域名可用（未被占用）」，不要说「公网 DNS 查不到」。
   - `npm test` 通过/跳过数、`doctor` 明细、`/healthz 200`、`/mcp/v1 401`、无关依赖安全告警等全部静默处理；通过时只说一句「本地桥接已启动并自检通过」，仅在失败时报错。
3. **信息类内容全部后置**：
   - 环境信息、配置文件路径、热加载说明、日常运维命令与规则自定义说明，统一放在全部部署完成后的「收尾摘要」里，不要夹在提问阶段。
4. **写入红线**：
   - 在阶段二我明确确认前，不要写入本地配置文件、不要创建公网隧道、也不要启动后台服务。
5. **排障优先核对版本手册**：
   - 若部署或使用过程中出现连接异常、超时、隧道异常或环境报错，先核对仓库（或 GitHub 最新）`VERSION_MANUAL.md` 的已知问题清单，再查本机日志。

---

### 阶段零：仓库就位与静默读文档
1. 若尚未克隆本仓库，先向我确认本机存放路径（给出推荐目录；目标目录已存在先提示我），确认后再克隆；已在仓库目录内则直接继续。
2. 静默读取 `README.md`、`VERSION_MANUAL.md`、`.env.example` 与 `config/` 模板，不要向我复述读了什么。

---

### 阶段一：静默侦察与基础依赖准备
在后台静默检查以下环境信息，**不要猜测，也不要把通过项列给我看**：
1. 操作系统、当前登录用户（Windows 需非 `SYSTEM`，macOS/Linux 需非 `root`）、Node.js 版本（需 `>= 22.16`）。
2. 独立 `@openai/codex` CLI 路径与版本（Windows 排除 Codex 桌面端内置的无沙箱 `codex.exe`）。
3. Codex 登录状态与账号真实可用的 `model/list`。
4. 先只读检查 Codex App 最新编号的 `~/.codex/state_*.sqlite`（配置了 `CODEX_HOME` 时使用该目录），确认是否已有项目记录。同时参考 `~/.codex/.codex-global-state.json` 中的 `pinned-project-ids`（若有），通过同文件的 `local-projects` 识别置顶项目。仅在选用白名单模式或没有项目记录时扫描常见工作目录，只查看目录名与路径。
5. 若用户尚未指定「仅本地编程 Agent 直连」，检查是否已安装 `cloudflared` 或 `tailscale`（若已指定仅本地直连则跳过）。
6. **探测空闲本地端口**：默认从 `9088` 开始检查，若被占用则自动 `+1` 递增（`9089`、`9090`…）直到找到首个空闲端口。

**前置依赖自动安装与阻塞暂停规则**：
- **缺失独立 `@openai/codex` CLI**：无需提前询问，**默认直接执行安装**（`npm install -g @openai/codex`，Windows 下为 `npm.cmd install -g @openai/codex`）。仅当安装明显卡慢/超时（如超过 60 秒无进展）、网络报错或权限不足时，暂停并**只输出**该阻塞项、可能原因（如网络/代理/镜像）及手动安装命令，询问我如何处理。
- **Node.js 缺失或版本不足（`< 22.16`）**：
  - 若本机**未安装 Node**，或已装有 `nvm` / `fnm` 等版本管理器，默认直接静默安装 Node 22+（用 `nvm` / `fnm` 时避免覆盖原有全局默认版本，未安装时可用 `winget` / `brew`）；仅在安装明显卡慢/超时、失败或权限不足时暂停询问。
  - 若本机**已有全局旧版 Node 且无版本管理器**，为避免影响其他本地项目，暂停并只说明当前版本与升级命令，经我确认后再覆盖升级（或由我自行处理）。
- **未登录 Codex**：暂停并只提示我完成登录（如运行 `codex login`）及登录完成后告知你继续，不附带其他侦察明细与后续预告。

---

### 阶段二：确认接入方式与核对默认配置
侦察无阻塞后，按以下两块展示，只需确认第一块。将「<推荐项目名>」替换为实际推荐项目，优先从置顶项目中按名称找通用项目（如「通用」、General、Default、Inbox、Scratch），其次从全部项目中查找，再选首个可用项目。仅在没有项目和可用工作目录时询问是否新建默认工作目录。

若我在首条消息中已明确指定「仅本地编程 Agent 直连」，则跳过公网入口选项，只简要列出下方默认配置以及准备写入的本地 Agent MCP 配置路径，经我确认后直接进入阶段三。

**第一块：需要你确认（1 项）**

**接入方式**（请二选一）：
1. **仅本地编程 Agent 直连（最简，免域名与公网隧道）**：只用于本机 Antigravity、Claude Code、Cursor、DeepSeek Harness 等本地 Agent 接入 Codex 协同，无需公网入口与 Gemini 账号。
2. **远程接入 Gemini 网页端**（请先打开 `https://gemini.google.com/usage?hl=en` 确认页面右上角能看到 **`+ Custom`** 按钮，再选一种公网 HTTPS 入口并确认域名）：
   - **Cloudflare Named Tunnel（推荐）**：需托管在 Cloudflare 的自有域名，确认要使用的子域名（如 `codex.example.com`；确认未占用时直接提示「可用」）。
   - **Tailscale Funnel（无域名首选）**：免费获得固定 `*.ts.net` HTTPS 地址。
   - **自有 VPS / 反向代理 / frp**：提供公网 HTTPS 地址。
   - **Cloudflare Quick Tunnel（仅临时尝鲜）**：每次重启会换域名，导致 Gemini 绑定失效。

**第二块：以下将按默认配置自动完成**

- **本地端口与登录自启**：使用探测到的首个空闲端口（默认从 `9088` 起），并开启登录自启。
- **模型档位**：默认自动同步最新推荐模型策略，持续兼容最新模型，无需手动维护。
- **自动更新与更新提醒**：默认开启自动更新（无需手动确认的新版本自动升级）与更新提醒（每 6 小时检测一次最新 Release）。
- **项目访问与默认项目**：自动同步 Codex 全部项目（`all` 模式），默认项目为「<推荐项目名>」。

以上默认配置如需更改或了解详情，直接告诉我即可。

---

### 阶段三：静默落地与接入
我确认接入方式后开始执行：

1. **本地部署与静默自检（所有模式通用）**：
   - 安装依赖、构建、运行自动化测试；生成本地忽略文件（`.env`、`config/repos.json`，并从 `config/user-instructions.example.md` 复制生成 `config/user-instructions.md`），不改动 Git 追踪模板。
   - 若为**仅本地编程 Agent 直连**模式，`.env` 中的 `PUBLIC_BASE_URL` 填入本地占位值 `https://local.invalid`（仅用于满足桥接启动校验，不对外暴露公网端口）。
   - 运行 `npm run doctor`、默认开启登录自启、用 `npm run ctl -- start` 启动服务并验证本地健康检查。
   - 全部通过时只说一句「本地桥接已启动并自检通过」，仅在失败时报错。

2. **分支 A：仅本地编程 Agent 直连（跳过公网隧道与 Gemini 绑定）**：
   - 将本地 stdio MCP 入口配置写入当前（或用户指定的）本地编程 Agent（如 Antigravity、Claude Code、Cursor、DeepSeek Harness）的 MCP 配置文件：命令为 `node`，参数为 `["<仓库绝对路径>/dist/cli-mcp-local.js"]`，服务名建议 `codex-remote`（若已有同名条目先确认）。若当前 Agent 的配置位置未知或无法直接写入，则直接输出可直接粘贴的 JSON 配置片段并告知添加位置。
   - 给出简短验收引导（提示刷新/重启 MCP 连接后，试着让我调用 `codex_start` 或发起一次只读评审），并在最后附一份简洁的**收尾信息摘要**：
     - 本地监听端口与本地直连入口路径（`node <仓库绝对路径>/dist/cli-mcp-local.js`）
     - 项目访问模式与默认项目
     - 常用运维命令（`npm run ctl -- status / restart / stop / logs`、`npm run doctor`）
     - 默认自动启用最新模型策略与自动更新；个人协作偏好和项目列表可分别编辑 `config/user-instructions.md` 与 `config/repos.json`，均热加载生效；日后如需增加远程 Gemini 网页端接入，补充公网隧道并更新 `.env` 的 `PUBLIC_BASE_URL` 即可。

3. **分支 B：远程接入 Gemini 网页端 — 配置公网 HTTPS 入口**：
   - 选择 Cloudflare Named Tunnel 时，先确认桌面用户和本次登录的账户证书路径（Windows 默认 `%USERPROFILE%\.cloudflared\cert.pem`，macOS 默认 `~/.cloudflared/cert.pem`），记录文件是否已存在。已有证书用于本次配置时原样保留。需要新登录时，待用户完成授权后在本机记录新证书的路径与 SHA-256，勿输出凭证内容。
   - 若需要我进行浏览器授权（如 `cloudflared tunnel login` 或 Tailscale 开启 Funnel），暂停并**只输出我要执行的命令与浏览器点击动作**。
   - 我完成后，静默完成隧道创建、自启配置与公网健康检查（失败才报错）。
   - Windows 首次配置或变更域名、端口时运行 `deploy/start-tunnel.ps1 -Configure`。日常启动与登录自启均运行无参数的 `deploy/start-tunnel.ps1`。macOS 同样仅在配置阶段创建隧道与 DNS 路由，日常启动与自启使用 `cloudflared tunnel --config <配置文件> run <UUID>`。运行配置须引用隧道 UUID 和对应的 JSON。
   - 通过日常启动入口启动连接器，确认该连接器就绪，并通过公网 HTTPS 请求 `/healthz` 得到桥接服务的 `status: ok`。若账户证书确由本次登录新建，且原路径仍为同一普通文件、SHA-256 一致、用户也未要求保留，则删除该本地文件。部署前已有、来源不明、验收失败或用户要求保留时均保留证书。始终保留隧道 JSON 和运行配置，账户令牌的云端撤销由用户单独决定。

4. **分支 B：远程接入 Gemini 网页端 — 引导绑定与收尾**：
   - 给出简短 3 步操作：
     1. **必须直接打开 `https://gemini.google.com/usage?hl=en`**（或手动在对应页面地址后加 `?hl=en` 后缀，才能看到添加 MCP 的窗口），在 **Connectors** 页面右上角点击 **`+ Custom`**。
     2. 填入 `https://<你的域名>/mcp/v1`，**Client ID** 和 **Client Secret** 留空，点击 **Next**。
     3. 授权页打开后，把页面显示的**连接编号**发给我，我会通过 `npm run ctl -- copy-code <连接编号>` 将一次性短码复制到剪贴板，你直接粘贴提交即可。
   - 复制短码到剪贴板后，直接给出单句测试引导（无需再回来回复我「已绑定」）：
     > 如果绑定成功，可以直接在 Gemini 里发一句：`@Codex 帮我总结一下刚才在「<项目名>」里的部署对话`
   - 在最后附一份简洁的**收尾信息摘要**：
     - 公网 MCP 地址与本地监听端口
     - 项目访问模式与默认项目
     - 常用运维命令（`npm run ctl -- status / restart / stop / logs`、`npm run doctor`）
     - 默认自动启用最新模型策略与自动更新；如需自定义单个档位模型或在 `.env` 中关闭更新提醒/自动更新，查看 `docs/REFERENCE.md`。
     - 个人协作偏好和项目列表可分别编辑 `config/user-instructions.md` 与 `config/repos.json`，均热加载生效。
```
