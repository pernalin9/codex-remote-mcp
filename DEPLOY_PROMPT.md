# 使用 Codex 部署 Codex Remote MCP

推荐直接按 [README.md](README.md) 的「快速开始」，向本机 Codex 发送一句话指令，由它自动克隆仓库并读取本文件引导部署；若你已自行克隆仓库，也可直接将下方整段 Prompt 复制发送给本机 Codex。

---

```markdown
请帮我部署并配置 `codex-remote-mcp`（Gemini 网页端与我本机 Codex 的协作桥）。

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

### 阶段一：静默只读侦察
在后台静默检查以下环境信息，**不要猜测，也不要把通过项列给我看**：
1. 操作系统、当前登录用户（Windows 需非 `SYSTEM`，macOS/Linux 需非 `root`）、Node.js 版本（需 `>= 22.16`）。
2. 独立 `@openai/codex` CLI 路径与版本（Windows 排除 Codex 桌面端内置的无沙箱 `codex.exe`）。
3. Codex 登录状态与账号真实可用的 `model/list`。
4. 先只读检查 Codex App 最新编号的 `~/.codex/state_*.sqlite`（配置了 `CODEX_HOME` 时使用该目录），确认是否已有项目记录。同时参考 `~/.codex/.codex-global-state.json` 中的 `pinned-project-ids`（若有），通过同文件的 `local-projects` 识别置顶项目。仅在选用白名单模式或没有项目记录时扫描常见工作目录，只查看目录名与路径。
5. 是否已安装 `cloudflared` 或 `tailscale`。
6. **探测空闲本地端口**：默认从 `9088` 开始检查，若被占用则自动 `+1` 递增（`9089`、`9090`…）直到找到首个空闲端口。

**阻塞暂停规则**：
- 若未找到独立 `@openai/codex` CLI，立即暂停，**只输出**以下必要信息（不附带其他侦察明细与后续预告）：
  > 安装本 MCP 需要独立的 `@openai/codex` CLI，可执行以下命令安装：
  > `npm install -g @openai/codex`（Windows 下为 `npm.cmd install -g @openai/codex`）
  > 是否允许我直接帮你安装？（也可以你自行安装后告诉我）
- 若 Node 版本不足或未登录 Codex，同样只报该阻塞项和对应命令。

---

### 阶段二：一次性确认 4 项决策
侦察无阻塞后，一次性向我确认以下 4 项（简洁排版，禁止大段文字混排）：

1. **公网 HTTPS 暴露方案**（请我选择并确认域名）：
   - **Cloudflare Named Tunnel（推荐）**：需托管在 Cloudflare 的自有域名，确认要使用的子域名（如 `codex.example.com`；确认未占用时直接提示「可用」）。
   - **Tailscale Funnel（无域名首选）**：免费获得固定 `*.ts.net` HTTPS 地址。
   - **自有 VPS / 反向代理 / frp**：提供公网 HTTPS 地址。
   - **Cloudflare Quick Tunnel（仅临时尝鲜）**：每次重启会换域名，导致 Gemini 绑定失效。

2. **本地端口与登录自启**
   - 默认使用阶段一探测到的首个空闲端口（从 `9088` 起），并开启登录自启。回复「默认即可」确认。

3. **模型档位（`config/profiles.json`）**：
   - 使用以下 5 个语义档位（不设 `reasoning` 档位），基准推荐采用 `模型系列-推理强度` 表述：
     - `default`：`astra-medium` — 日常对话与通用任务（兼顾响应速度与订阅额度续航）
     - `coding`：`astra-medium` — 常规代码编写、修改与验证（主力高性价比档位，复杂难题可单次传参升档）
     - `probe`：`terra-medium` — 快速低成本只读探查、定位文件与单点事实查询
     - `review`：`astra-high` — 常规代码与方案评审
     - `deep_review`：`astra-xhigh` — 复杂架构评审、跨模块疑难排错与深度推演
   - **代际演进规则**：上述组合为当前基准推荐，不是死锁名单。结合 `model/list` 检查：若账号未开放目标系列、默认系列已过时，或已有新一代模型在同定位（速度/成本/能力权衡）下实现帕累托更优（例如账号仅开放 `sol` 系列，或下一代新版模型在速度与能力上全面超越旧代），可结合 `model/list` 与联网搜索自行替换为更优的可用同定位模型。
   - 向我展示时使用**简洁表格**（只列：档位、模型与强度、用途说明），提示回复「默认即可」即可确认。

4. **项目访问模式与默认项目（`config/repos.json`）**
   - 默认推荐 `all`，自动同步 Codex App 全部项目，新增项目免配置即用。也可选 `allowlist`，仅在选用白名单时展示候选目录供挑选。
   - 从可用项目中推荐默认项目：优先按名称从置顶项目中找通用用途的项目（如「通用」、General、Default、Inbox、Scratch），其次在全部项目中按名称查找，仍无合适候选时推荐列表中首个可用项目。
   - 直接报出推荐结果。回复「默认即可」可同时确认访问模式和默认项目。有现成项目就直接推荐，避免引导用户新建目录或切回 Codex App 建项目。仅当本机既无项目也无可用工作目录时，才询问是否新建默认工作目录。
   - 可随时在 `repos.json` 中添加短简称或补充目录，保存后热加载。

*(注：协作规则无需询问——系统规则直接使用仓库自带的 `config/gemini-instructions.md`，个人规则在阶段三静默从模板复制生成 `config/user-instructions.md`。)*

---

### 阶段三：静默落地与精简绑定
我确认上述 4 项后开始执行：

1. **本地部署与静默自检**：
   - 安装依赖、构建、运行自动化测试；生成本地忽略文件（`.env`、`config/repos.json`、`config/profiles.json`，并从 `config/user-instructions.example.md` 复制生成 `config/user-instructions.md`），不改动 Git 追踪模板。
   - 运行 `npm run doctor`、按需配置登录自启、用 `npm run ctl -- start` 启动服务并验证本地健康检查。
   - 全部通过时只说一句「本地桥接已启动并自检通过」，仅在失败时报错。

2. **配置公网 HTTPS 入口**：
   - 选择 Cloudflare Named Tunnel 时，先确认桌面用户和本次登录的账户证书路径（Windows 默认 `%USERPROFILE%\.cloudflared\cert.pem`，macOS 默认 `~/.cloudflared/cert.pem`），记录文件是否已存在。已有证书用于本次配置时原样保留。需要新登录时，待用户完成授权后在本机记录新证书的路径与 SHA-256，勿输出凭证内容。
   - 若需要我进行浏览器授权（如 `cloudflared tunnel login` 或 Tailscale 开启 Funnel），暂停并**只输出我要执行的命令与浏览器点击动作**。
   - 我完成后，静默完成隧道创建、自启配置与公网健康检查（失败才报错）。
   - Windows 首次配置或变更域名、端口时运行 `deploy/start-tunnel.ps1 -Configure`。日常启动与登录自启均运行无参数的 `deploy/start-tunnel.ps1`。macOS 同样仅在配置阶段创建隧道与 DNS 路由，日常启动与自启使用 `cloudflared tunnel --config <配置文件> run <UUID>`。运行配置须引用隧道 UUID 和对应的 JSON。
   - 通过日常启动入口启动连接器，确认该连接器就绪，并通过公网 HTTPS 请求 `/healthz` 得到桥接服务的 `status: ok`。若账户证书确由本次登录新建，且原路径仍为同一普通文件、SHA-256 一致、用户也未要求保留，则删除该本地文件。部署前已有、来源不明、验收失败或用户要求保留时均保留证书。始终保留隧道 JSON 和运行配置，账户令牌的云端撤销由用户单独决定。

3. **引导绑定 Gemini**：
   - 给出简短 3 步操作：
     1. 打开 Gemini 网页端（若界面看不到 Custom Apps，直接访问 `https://gemini.google.com/usage?hl=en`），进入 **Settings → Connected Apps → Custom apps → Add a custom app**。
     2. 填入 `https://<你的域名>/mcp/v1`，**Client ID** 和 **Client Secret** 留空，点击 **Next**。
     3. 授权页打开后，把页面显示的**连接编号**发给我，我会通过 `npm run ctl -- copy-code <连接编号>` 将一次性短码复制到剪贴板，你直接粘贴提交即可。

4. **交付短码 + 单句引导验收 + 收尾摘要**：
   - 复制短码到剪贴板后，直接给出单句测试引导（无需再回来回复我「已绑定」）：
     > 如果绑定成功，可以直接在 Gemini 里发一句：`@Codex 帮我总结一下刚才在「<项目名>」里的部署对话`
   - 在最后附一份简洁的**收尾信息摘要**：
     - 公网 MCP 地址与本地监听端口
     - 项目访问模式与默认项目
     - 常用运维命令（`npm run ctl -- status / restart / stop / logs`、`npm run doctor`）
     - 自定义提示：个人协作偏好可直接编辑 `config/user-instructions.md`，模型档位编辑 `config/profiles.json`，项目列表编辑 `config/repos.json`，均热加载无需重启；后续升级或遇到问题，可直接发 README 里的检查更新指令核对最新 `VERSION_MANUAL.md`。
```
