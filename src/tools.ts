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
const wait=z.number().int().min(0).max(50).default(defaultWaitSeconds).describe("等待秒数，0立即返回");
const repoName=str.describe("项目名或别名");
const threadId=z.string().uuid().describe("线程 ID");
const offset=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional();
function safe(fn:()=>unknown){
  return Promise.resolve().then(fn).then(reply).catch(e=>({isError:true,content:[{type:"text" as const,text:JSON.stringify({
    error:e instanceof Error && /^[A-Z_]+$/.test(e.message)?e.message:fileError(e),
    running_writers:e instanceof RepoBusyError?e.running_writers:undefined,
    reason:e instanceof BridgePreflightError?e.reason:undefined
  })}]}));
}
// Gemini 兼容措施：readOnlyHint=false 会逐次弹窗，“始终允许”有时失效。按轮计费使 MCP 实际难以使用，故保留现有标记。
function annotations(title:string,readOnlyHint:boolean,destructiveHint=false,idempotentHint=readOnlyHint,openWorldHint=false){
  return {title,readOnlyHint,destructiveHint,idempotentHint,openWorldHint};
}
export function registerTools(server:McpServer,jobs:Jobs,start:StartTool,full:boolean,getProject:ProjectTool,manage:ThreadManagement,
  restartBridge?:(force:boolean,key?:string)=>ReturnType<Jobs["restartBridge"]>,media?:MediaOps,localOnly=false,
  update?:(force:boolean,key?:string)=>ReturnType<Jobs["restartBridge"]>){
  const input={
    prompt:z.string().trim().min(1).max(32768).describe("任务与验收要求"),
    repo:repoName.optional().describe("项目名或别名"),
    thread_id:threadId.optional().describe("续接线程 ID"),
    title:str.optional().describe("新线程标题"),
    profile:str.optional().describe("档位，默认 default"),
    model_override:str.optional().describe("指定模型"),
    reasoning_effort:z.enum(["low","medium","high","xhigh"]).optional().describe("指定推理强度"),
    wait_seconds:wait,
    allow_queue:z.boolean().optional().describe("普通文本续接默认可排队"),
    idempotency_key:str.optional().describe("重试复用同一键"),
    network_access:z.boolean().default(false).describe("本轮允许联网"),
    local_images:z.array(str.describe("项目相对路径")).max(4).optional()
      .describe("PNG/JPEG/GIF/WebP，每张≤10 MiB")
  };
  const access=()=>{if(!full)throw Error("RELINK_REQUIRED");};
  server.registerTool("codex_get_project",{
    description:"查看项目、搜索会话标题或读取线程历史。",
    inputSchema:{
      repo:repoName.optional().describe("项目名或别名，可跨项目搜索"),
      query:z.string().trim().min(1).max(200).optional().describe("标题子串"),
      limit:z.number().int().min(1).max(50).default(20).describe("会话或轮次目录页大小"),
      thread_id:threadId.optional().describe("读历史，需 repo"),
      view:z.enum(["full","outline"]).default("full").describe("正文或轮次目录"),
      cursor:z.string().min(1).max(2048).optional().describe("目录 next_cursor"),
      offset:offset.describe("正文 next_offset"),
      last_turns:z.number().int().min(1).max(20).optional().describe("正文最近轮数"),
      anchor_turn_id:z.string().min(1).max(128).optional().describe("固定最近轮次窗口")
    },annotations:annotations("查看项目与会话",true)
  },(args,extra)=>safe(()=>getProject(args,extra.signal)));
  const namedThread={repo:repoName,thread_id:threadId,title:z.string().trim().min(1).max(120).describe("线程标题")};
  server.registerTool("codex_thread",{
    description:"从已完成轮次分叉或重命名线程。",
    inputSchema:{
      action:z.enum(["fork","rename"]).describe("分叉或改名"),
      ...namedThread,
      last_turn_id:z.string().trim().min(1).max(128).optional().describe("fork 必填，含该轮")
    },annotations:annotations("管理线程",false,false,false)
  },({action,last_turn_id,...thread},extra)=>safe(()=>{
    access();
    if(action==="rename")return jobs.mutate(extra.signal,signal=>manage.rename(thread,signal));
    if(!last_turn_id)throw Error("INVALID_FORK_REQUEST");
    return jobs.mutate(extra.signal,signal=>manage.fork({...thread,last_turn_id},signal));
  }));
  server.registerTool("codex_review",{description:"提交只读评审。",inputSchema:z.object({...input,ephemeral:z.boolean().optional().describe("临时评审，不传 thread_id")}).strict(),annotations:annotations("只读评审",true,false,false,true)},args=>safe(()=>jobs.submit("review",{...args,autoReview:full,allow_queue: full ? args.allow_queue : false,allow_preview:!localOnly,include_marker_hints:!localOnly})));
  server.registerTool("codex_execute",{description:"执行已授权的写任务。",inputSchema:{
    ...input,
    allow_parallel:z.boolean().default(false).describe("明确授权同仓并发"),
    full_access:z.boolean().default(false).describe("明确授权且在白名单内"),
    fork_from:z.object({
      thread_id:threadId.describe("父线程 ID"),
      last_turn_id:z.string().min(1).max(128).describe("含该已完成轮次"),
      title:namedThread.title
    }).optional().describe("分叉执行，需 repo，勿传顶层线程和标题")
  },annotations:annotations("执行修改",!localOnly,true,false,true)},args=>safe(()=>{access();return jobs.submit("execute",{...args,allow_preview:!localOnly,include_marker_hints:!localOnly});}));
  const id={job_id:z.string().uuid().describe("任务 ID")};
  server.registerTool("codex_get_result",{
    description:"按 job_id 查结果，省略则列最近任务。",
    inputSchema:{
      job_id:id.job_id.optional().describe("任务 ID"),
      wait_seconds:wait,
      offset:offset.describe("正文 next_offset"),
      repo:repoName.optional().describe("项目筛选"),
      thread_id:threadId.optional().describe("线程筛选"),
      limit:z.number().int().min(1).max(30).default(10).describe("列表条数")
    },annotations:annotations("查询任务",true)
  },a=>safe(()=>a.job_id ? jobs.get(a.job_id,a.wait_seconds,a.offset) : jobs.list(a.limit,a.thread_id,a.repo)));
  server.registerTool("codex_cancel_task",{description:"中止指定任务。",inputSchema:id,annotations:annotations("中止任务",!localOnly,true,false)},args=>safe(()=>{access();return jobs.cancel(args.job_id);}));
  server.registerTool("codex_restart_server",{description:"重启 Codex、桥接或升级桥接。",inputSchema:{
    force:z.boolean().default(false).describe("先中止在途任务"),
    scope:z.enum(["codex","bridge","update"]).default("codex").describe("重启范围"),
    idempotency_key:str.optional().describe("重试复用同一键")
  },annotations:annotations("重启服务",!localOnly,true,false)},args=>safe(async()=>{access();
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
    description:"按层列出项目文件和目录。",
    inputSchema:{
      repo:repoName,
      subdir:str.optional().describe("起始子目录"),
      max_depth:z.number().int().min(1).max(6).default(3).describe("深度，直接子项为1"),
      limit:z.number().int().min(1).max(300).default(100).describe("条目上限"),
      exclude:z.array(str).max(20).optional().describe("排除名称或相对路径前缀"),
      filter:str.optional().describe("路径子串，忽略大小写")
    },annotations:annotations("浏览项目目录",true)
  },a=>safe(async()=>listFiles(await resolveProjectPath(a.repo),a)));
  server.registerTool("repo_read_file",{description:"按行读取或搜索单个文本文件，has_more 为 true 时用 next_start_line 续读。",inputSchema:{
    repo:repoName,
    relative_path:str.describe("项目相对路径"),
    start_line:z.number().int().positive().optional().describe("起始行，默认1"),
    end_line:z.number().int().positive().optional().describe("含末行，默认300行，最多500行"),
    search_query:str.optional().describe("子串，忽略大小写，最多10处"),
    context_lines:z.number().int().min(0).max(20).optional().describe("前后各默认5行"),
    with_line_numbers:z.boolean().optional().describe("默认带行号"),
    max_chars:z.number().int().min(1).max(40000).optional().describe("字符上限，默认20000")
  },annotations:annotations("读取文件",true)},a=>safe(async()=>readFile(await resolveProjectPath(a.repo),a)));
  server.registerTool("repo_write_file",{description:"原子保存或更新交接文件。",inputSchema:{
    repo:repoName,
    filename:str.describe("相对 .ai-handoff/"),
    content:z.string().max(1048576).optional().describe("全文≤1 MiB，与 edits 二选一"),
    edits:z.array(z.object({old_text:z.string(),new_text:z.string()})).optional()
      .describe("顺序替换，原文须非空且唯一"),
    expected_sha256:z.string().optional().describe("原文件 SHA-256"),
    overwrite:z.boolean().default(true).describe("允许覆盖")
  },annotations:annotations("写入交接文件",true,true,false)},a=>safe(async()=>{
    access();jobs.assertMutable();const dir=await resolveProjectPath(a.repo);jobs.assertMutable();return writeFile(dir,a.filename,a);
  }));
  if(media){
    server.registerTool("repo_preview",{
      description:"创建动态文件预览链接。",
      inputSchema:{
        repo:repoName.optional().describe("项目名或别名"),
        title:z.string().trim().min(1).max(200).optional().describe("预览标题"),
        items:z.array(z.object({
          path:str.describe("项目相对路径"),
          caption:z.string().trim().min(1).max(500).optional().describe("图注")
        })).min(1).max(12).describe("预览清单")
      },annotations:annotations("生成多媒体预览",true)
    },a=>safe(async()=>media.createMediaView(await resolveProjectPath(a.repo),a.items,a.title)));
    server.registerTool("repo_upload_url",{
      description:"签发15分钟一次性上传链接。",
      inputSchema:{
        repo:repoName.optional().describe("项目名或别名"),
        filename:str.optional().describe("暂存文件名，无目录"),
        target_path:str.optional().describe("项目相对路径"),
        overwrite:z.boolean().optional().describe("暂存默认开，指定路径默认关"),
        max_bytes:z.number().int().min(1).max(100*1024*1024).optional().describe("上限100 MiB")
      },annotations:annotations("签发文件回传链接",true,true,false)
    },a=>safe(async()=>{
      access();jobs.assertMutable();const dir=await resolveProjectPath(a.repo);jobs.assertMutable();jobs.assertFree(dir);
      return media.createUploadTicket(dir,a);
    }));
  }
}

