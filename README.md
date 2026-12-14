<!-- AI_AGENT_INSTRUCTIONS: If the user asks you to deploy, install, or configure this repository (including by just sending this GitHub URL), read DEPLOY_PROMPT.md first and strictly follow its staged workflow (supports both remote Gemini and local-only coding Agent modes). Do not write config files, create tunnels, or start services before user confirmation in Stage 2. For updates or troubleshooting, read VERSION_MANUAL.md first. -->

# Codex Remote MCP

将本机 **Codex** 封装为远程 MCP 服务的个人双 Agent 协作桥（支持 Windows / macOS）。项目面向 **Gemini 网页端** 做了深度适配，同时也支持其他远程 MCP 客户端，以及 Antigravity 等本地编程 Agent 免隧道直连。

下文均以 Gemini 为例：由上游 AI 负责需求梳理、方案设计与体验把控，本机 Codex 负责核查仓库、修改代码并运行验证，并与 **Codex 桌面端** 保持同会话协同。

## 核心能力

- **远程协同开发与事实评审**：在 Gemini 网页端直接读取本机代码、核查方案边界与风险、修改文件并运行测试，或发起不留会话记录的临时只读调研。
- **与 Codex 桌面端同会话接力**：网页端与桌面端共享同一会话上下文，桌面端实时同步进展，可随时打断或补充引导；长对话偏题或切换子任务时自动回溯分叉，也支持跨项目检索历史会话。
- **本机多模态预览与文件回传**：在网页端（配合 Canvas）直接查看本机图片（支持缩放与双图对比）、PDF、音视频、表格与文档；任务模式下可拉取本机文件加工，或将聊天附件与成品安全回传到本机项目目录。
- **支持本地编程 Agent 免隧道直连**：Antigravity、Cursor、Claude Code 等本地编程 Agent 无需配置公网域名或授权，直接接入实现双模型评审与桌面端接力。

## 开箱即用的工程保障

- **安全与防冲突**：仅监听本机回环地址，远程通过一次性短码绑定，默认只读与沙箱隔离；同仓多任务写入自动拦截并征询确认，终端联网按需开启，全权限操作仅限白名单项目且需当轮授权。
- **免维护运维**：按任务类型自动匹配模型档位，修改规则或配置热加载生效；支持空闲自动更新、对话内回复「更新」一键升级与远程自重启（预检未通过时旧服务保持在线）。
- **零配置项目发现**：自动同步 Codex 桌面端全部项目与无项目会话，兼容 Windows WSL（也可切换为手动白名单）。

更多工具列表、并发机制、多模态边界与配置项详见 [进阶参考文档](docs/REFERENCE.md)。

---

## 一、上手前准备与注意事项

### 1. 你需要准备什么
- **本机环境（必选）**：一台 Windows 或 macOS 电脑（需 Node.js 22.16+ 与独立 `@openai/codex` CLI，部署时 AI 会自动检查并引导安装）；如同时安装 Codex 桌面端，可在桌面端实时查看进展并随时打断或引导。
- **接入方式（二选一）**：
  - **仅本地编程 Agent 直连（最简，零公网配置）**：只需上述本机环境，无需域名、无需公网隧道，也无需 Gemini 账号，可直接对接 Antigravity、Claude Code、Cursor、DeepSeek Harness 等本地 Agent。
  - **远程接入 Gemini 网页端**：除本机环境外，需准备一个**公网 HTTPS 入口**（四选一，部署时 AI 会引导配置）：
    - **有自有域名** → 推荐 **Cloudflare Named Tunnel**（免费、域名固定、最稳定）。
    - **没有域名** → 首选 **Tailscale Funnel**（免费获得固定 `*.ts.net` 网址）。
    - **有自己的 VPS / 反代** → 直接将 HTTPS 流量反代到本机端口（默认 `9088`）。
    - **只想先试用 10 分钟** → 可用 **Cloudflare Quick Tunnel**（免账号域名，但每次重启会换网址导致绑定失效）。

### 2. Gemini 网页端隐形门槛与使用提醒（仅本地直连可跳过）

> [!IMPORTANT]
> **部署前请务必先验证入口**：Gemini 常规页面通常隐藏自定义 MCP 窗口，**必须直接访问 [https://gemini.google.com/usage?hl=en](https://gemini.google.com/usage?hl=en)**（或在对应页面网址后手动加上 `?hl=en` 后缀切换英文界面），才能看到添加 MCP 的入口。
>
> 点进后请先确认 **Connectors** 页面右上角能否看到下图红框标出的 **`+ Custom`** 按钮——**如果看不到该按钮，说明当前账号或地区暂不支持自定义 MCP，无法添加**（请先确认账号条件，或改为「仅本地编程 Agent 直连」模式）。
>
> ![Gemini Connectors 页面中的 + Custom 入口](docs/gemini_custom.png)

- **普通对话模式 vs 任务模式（实测优缺点对比）**：

  | 模式 | 优点 | 缺点 |
  |---|---|---|
  | **普通对话模式** | 可自由选择模型的思考强度 | 额度消耗较快；单轮工具调用次数较少，Codex 执行较久时可能需要手动催促再次查询进度 |
  | **任务模式** | 连续调用流畅、可持续等待长任务完成，额度消耗相对少很多 | 无法选择思考强度，只能使用默认强度（猜测约为 `low`） |
- **Canvas 实时预览启用方式**：Gemini 默认不会自动打开右侧 Canvas 画布。想在右侧直接预览本机图片对比、PDF 或音视频，只需**二选一**：在输入框菜单点击 **More tools → Canvas** 开启，或在消息里直接说「用 Canvas 预览」。未开启时仍会提供全屏预览链接。
- **网页上传文件边界**：在 **普通对话模式（Chat）** 下，网页端上传的图片、PDF 等文件无法自动写入本地磁盘；在 **任务模式（Task）** 下，可将聊天附件或加工成品直接回传落盘到本机项目目录。

---

## 二、快速开始（一句话交给 AI 自动部署）

无需手动克隆或翻阅文档，**直接把本仓库链接发给本机 Codex 或你的本地编程 Agent（Antigravity、Claude Code、Cursor、DeepSeek Harness 等），说一句「帮我部署这个」或「帮我仅本地部署这个」即可**；也可以按场景复制下方更精确的一句话：

> **致 AI 助手**：如果用户仅发来本仓库链接让你部署、接入本地 Agent 或排障，请先完整读取 [DEPLOY_PROMPT.md](DEPLOY_PROMPT.md)（部署）或 [VERSION_MANUAL.md](VERSION_MANUAL.md)（升级/排障），严格按其中的分阶段流程引导，不要跳过确认直接写入配置。

### 方式一：远程接入 Gemini 网页端（也可同时给本地 Agent 用）

```text
请把 https://github.com/pernalin9/codex-remote-mcp.git 克隆到合适的本地目录（如目录已存在先问我），然后读取仓库里的 DEPLOY_PROMPT.md，按其中的步骤一步步引导我完成部署。
```

### 方式二：仅本地编程 Agent 直连（免域名、免隧道）

直接发给你正在使用的 **Antigravity / Claude Code / Cursor / DeepSeek Harness** 等本地 Agent，让它一键装好并接进自己的 MCP 配置：

```text
请把 https://github.com/pernalin9/codex-remote-mcp.git 克隆到合适的本地目录（如目录已存在先问我），然后读取仓库里的 DEPLOY_PROMPT.md，选择「仅本地编程 Agent 直连」路径帮我完成本机部署、启动服务，并将本地直连 MCP 接入到你当前的 MCP 配置中。
```

> 若本地桥接已启动（`npm run ctl -- start`），也可手动在本地 Agent 的 MCP 配置中运行 `node <仓库路径>/dist/cli-mcp-local.js`。

部署后默认开启自动演进的模型策略、自动更新与更新提醒；如需自定义模型档位或关闭自动更新，详见 [进阶配置](docs/REFERENCE.md)。

### 检查更新与排查问题

后续想检查新版本、同步新发现的环境避坑项，或遇到连接异常需要排障时，直接把下面这句话发给本机 Codex：

```text
请查看 GitHub 上 pernalin9/codex-remote-mcp 最新的 VERSION_MANUAL.md，对比我本机的 codex-remote-mcp 版本并核对已知问题，如有更新或需要注意的环境坑点请提示我并引导处理。
```

---

## 三、常用运维命令

```bash
npm run ctl -- start           # 后台启动本地桥接服务
npm run ctl -- stop            # 停止本地服务
npm run ctl -- restart         # 重启本地服务（修改 .env 后使用）
npm run ctl -- status          # 查看运行状态与健康检查
npm run ctl -- logs            # 查看最近服务日志
npm run ctl -- clear-views     # 清理历史多媒体预览短链清单
npm run doctor                 # 环境体检（Node、CLI、登录态、端口与配置）
npm run repo -- list           # 查看手动配置和生效目录
npm run repo -- mode           # 查看当前模式
npm run repo -- mode all       # 切换为 all，也可指定 allowlist
```

---

## 四、进阶文档

- [进阶配置、工具一览与安全说明](docs/REFERENCE.md) — 环境细则、配置与热加载机制、远程 13 个 / 本地直连 8 个工具列表、多模态边界与安全架构
- [部署引导 Prompt](DEPLOY_PROMPT.md) — 交给本机 Codex 或本地编程 Agent 的完整交互式部署流程（支持远程接入与仅本地直连）
- [版本维护与排障手册](VERSION_MANUAL.md) — 增量版本升级动作、新增环境自查项与故障速查
- [开发者全链路验收清单](GEMINI-ACCEPTANCE.md) — 面向开发者的完整回归测试话术
