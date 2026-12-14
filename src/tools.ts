import type {ThreadManagement} from "./thread-management.js";
import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {z} from "zod";
import {BridgePreflightError,Jobs,RepoBusyError,defaultWaitSeconds} from "./jobs.js";
import {fileError,listFiles,readFile,writeFile} from "./file-ops.js";
import {resolveProjectPath} from "./projects.js";
import {reply} from "./tool-response.js";
import type {StartTool,ProjectTool} from "./start.js";
import type { MediaItemInput } from "./media.js";
export interface MediaOps {
  createMediaView(root: string, items: MediaItemInput[], title?: string): unknown;
  createUploadTicket(root: string, opts: { filename?: string; target_path?: string; overwrite?: boolean; max_bytes?: number }): unknown;
}
const str=z.string().trim().min(1).max(512);
const wait=z.number().int().min(0).max(50).default(defaultWaitSeconds).describe("等待秒数 0–50，默认 30，0 立即返回。");
const repoName=str.describe("接受已配置项目的全称或别名，忽略大小写。");
const threadId=z.string().uuid().describe("已有 Codex 线程的 thread_id。");
const offset=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional();
function safe<T>(fn:()=>T|Promise<T>){
  return Promise.resolve().then(fn).then(reply).catch(e=>({isError:true,content:[{type:"text" as const,text:JSON.stringify({
    error:e instanceof Error && /^[A-Z_]+$/.test(e.message)?e.message:fileError(e),
    running_writers:e instanceof RepoBusyError?e.running_writers:undefined,
    reason:e instanceof BridgePreflightError?e.reason:undefined
  })}]}));
}
function annotations(title:string,readOnlyHint:boolean,destructiveHint=false,idempotentHint=readOnlyHint,openWorldHint=false){
  return {title,readOnlyHint,destructiveHint,idempotentHint,openWorldHint};
}
export function registerTools(server:McpServer,jobs:Jobs,start:StartTool,full:boolean,getProject:ProjectTool,manage:ThreadManagement,
  restartBridge?:(force:boolean,key?:string)=>ReturnType<Jobs["restartBridge"]>,media?:MediaOps,localOnly=false,
  update?:(force:boolean,key?:string)=>ReturnType<Jobs["restartBridge"]>){
  const input={
    prompt:z.string().trim().min(1).max(32768).describe("交给 Codex 的任务和验收要求。"),
    repo:repoName.optional().describe("项目全称或别名。续接时省略可按线程归属识别，新任务省略则使用默认项目。"),
    thread_id:threadId.optional().describe("续接已有线程时传入其 thread_id，省略时创建新线程。"),
    title:str.optional().describe("新线程的显示名称，省略时从任务文本生成。"),
    profile:str.optional().describe("从 codex_start 返回的 profiles 选择档位，默认 default。"),
    model_override:str.optional().describe("显式指定模型，覆盖档位的模型设置。"),
    reasoning_effort:z.enum(["low","medium","high","xhigh"]).optional().describe("覆盖档位的推理强度。"),
    wait_seconds:wait,
    allow_queue:z.boolean().optional().describe("默认对普通文本续接自动启用队列兜底（遇桌面写锁时沿用原会话设置执行）。需要严格固定本轮模型或沙箱设置、禁用队列时传 false。"),
    idempotency_key:str.optional().describe("同一次投递或执行重试沿用原键和参数。不同任务使用不同键。"),
    network_access:z.boolean().default(false).describe("默认 false。传 true 仅对此轮开启终端沙箱网络；读写权限由工具类型决定。"),
    local_images:z.array(str.describe("一张仓库内图片的相对路径。")).max(4).optional()
      .describe("随任务传给 Codex 的仓库内图片。支持 PNG、JPEG、GIF、WebP，最多 4 张，每张最多 10 MiB。")
  };
  const access=()=>{if(!full)throw Error("RELINK_REQUIRED");};
  server.registerTool("codex_get_project",{
    description:"查看项目与最近会话，按关键词跨项目搜索会话标题，或按 thread_id 阅读历史正文和分叉所需的轮次目录。",
    inputSchema:{
      repo:repoName.optional().describe("项目全称或别名。提供 query 跨项目搜索会话标题时可省略。"),
      query:z.string().trim().min(1).max(200).optional().describe("按关键词子串过滤会话标题；省略 repo 时跨全部开放项目检索。"),
      limit:z.number().int().min(1).max(50).default(20).describe("最近会话或 outline 每页的最大条数，默认 20。"),
      thread_id:threadId.optional().describe("查看线程历史时指定 thread_id，省略时返回项目摘要。"),
      view:z.enum(["full","outline"]).default("full").describe("full 返回正文，outline 返回由新到旧的轮次预览，须提供 thread_id。"),
      cursor:z.string().min(1).max(2048).optional().describe("outline 翻页时传上一页 next_cursor，沿用项目、线程和 limit。"),
      offset:offset.describe("full 正文翻页时传上一页 next_offset，默认 0。"),
      last_turns:z.number().int().min(1).max(20).optional().describe("full 正文仅选择最近几轮，范围 1–20，翻页时沿用。"),
      anchor_turn_id:z.string().min(1).max(128).optional().describe("与 last_turns 一起传上一页返回的 anchor_turn_id，固定正文的轮次窗口。")
    },
    annotations:annotations("查看项目详情",true)
  },(args,extra)=>safe(()=>getProject(args,extra.signal)));
  const namedThread={repo:repoName,thread_id:threadId,title:z.string().trim().min(1).max(120).describe("线程的显示名称，最多 120 字符。")};
  server.registerTool("codex_fork",{description:"从选定的已完成轮次（含该轮）创建并命名持久分支。返回子线程 ID 供后续续接。",
    inputSchema:{...namedThread,last_turn_id:z.string().min(1).max(128).describe("作为分叉终点的已完成轮次 ID，分支包含该轮。")},annotations:annotations("从指定轮次分叉",true,false,false)},
    (args,extra)=>safe(()=>{access();return jobs.mutate(extra.signal,signal=>manage.fork(args,signal));}));
  server.registerTool("codex_rename_thread",{description:"更改指定项目中会话的显示名称。分支保留 [Gem][Fork] 前缀。",
    inputSchema:namedThread,annotations:annotations("重命名会话",true,false,true)},
    (args,extra)=>safe(()=>{access();return jobs.mutate(extra.signal,signal=>manage.rename(args,signal));}));
  server.registerTool("codex_review",{description:"只读评审。一次性独立调查传 ephemeral=true，省略 thread_id，凭 job_id 取结果。",inputSchema:z.object({...input,ephemeral:z.boolean().optional().describe("传 true 发起不保存线程的一次性评审，须省略 thread_id。")}).strict(),annotations:annotations("只读评审",true,false,false,true)},args=>safe(()=>jobs.submit("review",{...args,autoReview:full,allow_queue: full ? args.allow_queue : false})));
  server.registerTool("codex_execute",{description:"执行已授权的项目任务。需要从历史分叉并执行时，在同一次调用中传 fork_from。后续独立任务可多次执行，每次沿用返回的子线程 thread_id。",inputSchema:{
    ...input,
    allow_parallel:z.boolean().default(false).describe("仅在用户明确同意同仓并发写入后传 true，仍禁止同线程并发。"),
    full_access:z.boolean().default(false).describe("默认 false。仅对白名单内的实际项目按需启用全权限沙箱，须获得用户明确授权。"),
    fork_from:z.object({
      thread_id:threadId.describe("分叉来源的父线程 ID。"),
      last_turn_id:z.string().min(1).max(128).describe("要包含的最后一个已完成轮次 ID。"),
      title:namedThread.title
    }).optional().describe("创建并命名子线程后执行首个任务。须指定 repo，省略顶层 thread_id 和 title。")
  },annotations:annotations("执行修改",true,true,false,true)},args=>safe(()=>{access();return jobs.submit("execute",args);}));
  const id={job_id:z.string().uuid().describe("提交任务后返回的 job_id。")};
  server.registerTool("codex_get_result",{description:"查询阶段、最近活动和结果；传回 next_offset 续读。",inputSchema:{...id,wait_seconds:wait,offset:offset.describe("读取最终回复的后续页时传上一页 next_offset，默认 0。")},annotations:annotations("查询结果",true)},args=>safe(()=>jobs.get(args.job_id,args.wait_seconds,args.offset)));
  server.registerTool("codex_list_jobs",{description:"最近任务摘要，可按项目和线程过滤。",inputSchema:{repo:repoName.optional().describe("只返回此项目的任务，接受全称或别名。"),thread_id:threadId.optional().describe("只返回此线程的任务。"),limit:z.number().int().min(1).max(30).default(10).describe("最多返回的任务数，默认 10。")},annotations:annotations("最近任务",true)},args=>safe(()=>jobs.list(args.limit,args.thread_id,args.repo)));
  server.registerTool("codex_cancel_task",{description:"中止指定任务。",inputSchema:id,annotations:annotations("中止任务",true,true,false)},args=>safe(()=>{access();return jobs.cancel(args.job_id);}));
  server.registerTool("codex_restart_server",{description:"默认重启 Codex app-server 会话。scope=bridge 先隔离预检，再重启桥接主进程。scope=update 升级到最新 Release 并重启。",inputSchema:{
    force:z.boolean().default(false).describe("默认 false，存在运行中任务时返回 busy。传 true 先中止运行任务。"),
    scope:z.enum(["codex","bridge","update"]).default("codex").describe("默认 codex。bridge 重启桥接，重新加载 .env。update 执行原地升级。"),
    idempotency_key:str.optional().describe("重试同一次桥接重启时沿用此键。")
  },annotations:annotations("重启服务",true,true,false)},args=>safe(async()=>{access();
    if(args.scope==="update"){
      if(!update)throw Error("UPDATE_UNAVAILABLE");
      return update(args.force,args.idempotency_key);
    }
    if(args.scope==="bridge"){
      if(!restartBridge)throw Error("BRIDGE_RESTART_UNAVAILABLE");
      return restartBridge(args.force,args.idempotency_key);
    }
    return jobs.restart(args.force,async()=>{
      const result=await start({include_rules:false});
      if(result.runtime.app_server!=="reachable")throw Error("APP_SERVER_UNAVAILABLE");
      return result.runtime;
    });
  }));
  if(localOnly)return;
  server.registerTool("repo_list_files",{
    description:"按相对路径逐层浏览项目目录，支持普通文件硬链接，排除符号链接、敏感项和非普通文件。",
    inputSchema:{
      repo:repoName,
      subdir:str.optional().describe("相对仓库根的子目录，省略时从仓库根开始。"),
      max_depth:z.number().int().min(1).max(6).default(3).describe("相对子目录的遍历深度，直接子项为 1，默认 3。"),
      limit:z.number().int().min(1).max(300).default(100).describe("最多返回的条目数，默认 100。达到扫描或响应预算时也会标记 truncated。"),
      exclude:z.array(str).max(20).optional().describe("额外排除的名称或相对路径前缀，最多 20 项。"),
      filter:str.optional().describe("匹配仓库相对路径的大小写不敏感子串，例如 .ts。")
    },annotations:annotations("浏览项目目录",true)
  },a=>safe(async()=>listFiles(await resolveProjectPath(a.repo),a)));
  server.registerTool("repo_read_file",{description:"在指定项目按行或关键词读取文本。has_more 表示可续读，将 next_start_line 传给下一次调用。truncated 表示达到内容预算或搜索命中上限。",inputSchema:{
    repo:repoName,
    relative_path:str.describe("相对仓库根的文本文件路径。"),
    start_line:z.number().int().positive().optional().describe("起始行，从 1 开始，默认 1。搜索也从此行开始。"),
    end_line:z.number().int().positive().optional().describe("按行读取的末行，含该行。默认读取起始行起 300 行，最多 500 行。"),
    search_query:str.optional().describe("改用大小写不敏感的子串搜索，从起始行查找至多 10 个命中。"),
    context_lines:z.number().int().min(0).max(20).optional().describe("搜索结果每处命中前后的上下文行数，默认各 5 行。"),
    with_line_numbers:z.boolean().optional().describe("默认在返回文本中附行号。传 false 省略行号。"),
    max_chars:z.number().int().min(1).max(40000).optional().describe("返回文本的字符上限，默认 20000，最多 40000。")
  },annotations:annotations("读取文件",true)},a=>safe(async()=>readFile(await resolveProjectPath(a.repo),a)));
  server.registerTool("repo_write_file",{description:"在项目 .ai-handoff 内原子保存或局部更新 UTF-8 文件。可在 Codex 写任务运行期间交接草稿。",inputSchema:{
    repo:repoName,
    filename:str.describe("相对仓库 .ai-handoff/ 的文件路径，可含子目录。"),
    content:z.string().max(1048576).optional().describe("要保存的完整 UTF-8 文本，最多 1 MiB。与 edits 二选一。"),
    edits:z.array(z.object({old_text:z.string(),new_text:z.string()})).optional()
      .describe("对已有 UTF-8 文件按顺序替换。至少一项，每项 old_text 非空且必须唯一匹配。与 content 二选一。"),
    expected_sha256:z.string().optional().describe("已有文件的 64 位十六进制 SHA-256，例如 repo_read_file 返回的 sha256。版本不符时返回 sha256_mismatch。"),
    overwrite:z.boolean().default(true).describe("默认允许覆盖。传 false 时只能用 content 新建文件。")
  },annotations:annotations("写入交接文件",true,true,false)},a=>safe(async()=>{
    access();jobs.assertMutable();const dir=await resolveProjectPath(a.repo);jobs.assertMutable();return writeFile(dir,a.filename,a);
  }));
  if(media){
    server.registerTool("repo_preview",{
      description:"为仓库内 1–12 个多媒体或文档文件创建持久动态预览视图。向用户展示时请打开 Canvas（画布），将返回的 canvas_html 作为单文件 HTML 可交互页面直接预览/实时渲染，并在正文附 view_url 链接（勿在正文中贴裸 HTML 代码块）。",
      inputSchema:{
        repo:repoName.optional().describe("项目全称或别名，省略时使用默认项目。"),
        title:z.string().trim().min(1).max(200).optional().describe("预览页顶部标题，省略时取首个文件名。"),
        items:z.array(z.object({
          path:str.describe("相对仓库根的文件路径。"),
          caption:z.string().trim().min(1).max(500).optional().describe("可选的单文件动态说明文字。")
        })).min(1).max(12).describe("要装配进预览页的 1–12 个文件清单。")
      },annotations:annotations("生成多媒体预览",true)
    },a=>safe(async()=>media.createMediaView(await resolveProjectPath(a.repo),a.items,a.title)));
    server.registerTool("repo_upload_url",{
      description:"签发一次性预授权文件回传 URL（15 分钟有效，上限 100 MiB），供 Task VM 用 curl -T 将文件原子写入本机仓库。",
      inputSchema:{
        repo:repoName.optional().describe("项目全称或别名，省略时使用默认项目。"),
        filename:str.optional().describe("默认暂存文件名（不含子目录），省略 target_path 时写入 .ai-handoff/uploads/<filename>。"),
        target_path:str.optional().describe("显式指定的项目内相对落盘路径；指定时默认 overwrite=false。"),
        overwrite:z.boolean().optional().describe("是否允许覆盖同名文件。默认暂存箱为 true，显式 target_path 为 false。"),
        max_bytes:z.number().int().min(1).max(100*1024*1024).optional().describe("允许上传的最大字节数，上限 100 MiB。")
      },annotations:annotations("签发文件回传链接",true,true,false)
    },a=>safe(async()=>{
      access();jobs.assertMutable();const dir=await resolveProjectPath(a.repo);jobs.assertMutable();jobs.assertFree(dir);
      return media.createUploadTicket(dir,a);
    }));
  }
}

