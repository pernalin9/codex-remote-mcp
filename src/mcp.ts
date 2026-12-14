import {LOCAL_VERSION} from "./version.js";
import type {Updater} from "./updater.js";
import type {ThreadManagement} from "./thread-management.js";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import express from "express";
import type { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { installOAuth } from "./oauth.js";
import { installMedia } from "./media.js";
import type { StartTool, ProjectTool } from "./start.js";
import {Jobs,type BridgeRestartOps} from "./jobs.js";
import {registerTools,safe} from "./tools.js";
import { type Reviewer } from "./app-server-client.js";

export function redactLogPath(p: string): string {
  return p
    .replace(/^\/v\/[^/]+/, "/v/:id")
    .replace(/^\/f\/[^/]+\/[^/]+/, "/f/:id/:idx")
    .replace(/^\/z\/[^/]+/, "/z/:id")
    .replace(/^\/u\/[^/]+/, "/u/:token");
}

export function afterHttpResponse(res:ServerResponse,run:()=>void) {
  if(res.writableFinished){queueMicrotask(run);return;}
  const schedule=()=>{
    clearTimeout(fallback);
    res.off("finish",schedule);
    run();
  };
  const fallback=setTimeout(schedule,3000);
  res.once("finish",schedule);
}

function readJsonBody(req: IncomingMessage, maxBytes = 7 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) { req.destroy(); reject(Object.assign(new Error("payload_too_large"), { status: 413 })); return; }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error("invalid_json"), { status: 400 }));
      }
    });
  });
}

export function createApp(db: DatabaseSync, base: string, review: Reviewer, start: StartTool, getProject: ProjectTool, manage:ThreadManagement,bridgeRestart?:BridgeRestartOps,updater?:Updater) {
  const app = express();
  let previewHook: ((root: string, text: string, title?: string) => unknown) | undefined;
  const jobs=new Jobs(db,review,manage.fork,(root,text,title)=>previewHook?.(root,text,title));
  app.locals.jobs=jobs;
  app.disable("x-powered-by");
  app.use((req,res,next)=>{
    res.on("finish",()=>console.info(req.method+" "+redactLogPath(req.path).slice(0,120)+" "+res.statusCode));
    next();
  });
  const media = installMedia(app, db, base, jobs);
  previewHook = media.previewAttachments;
  app.locals.clearMediaViews = media.clearViews;
  app.use("/oauth",express.json({limit:"64kb"}));
  app.use(express.json({limit:"7mb"}),express.urlencoded({extended:false,limit:"64kb",parameterLimit:64}));
  const assets=fileURLToPath(new URL("../assets/",import.meta.url));
  app.get("/",(_req,res)=>res.type("html").send(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Codex Remote MCP</title>'+
    '<link rel="icon" type="image/png" sizes="512x512" href="/codex-remote.png"></head>'+
    '<body><img src="/codex-remote.png" width="48" height="48" alt=""> Codex Remote MCP</body></html>'
  ));
  app.get("/codex-remote.png",(_req,res)=>res.sendFile("codex-remote.png",{root:assets}));
  app.get("/favicon.ico",(_req,res)=>res.sendFile("favicon.ico",{root:assets}));
  app.get("/healthz",(_req,res)=>{res.json({status:"ok",milestone:1});});
  const {authorize,issueApprovalCode} = installOAuth(app,db,base);
  app.locals.issueApprovalCode=issueApprovalCode;

  function buildMcpServer(full: boolean, localOnly: boolean, res: ServerResponse) {
    const defaultMode = localOnly ? "local" : "chat";
    const instructions = localOnly
      ? "本地直连模式：首次调用可执行 codex_start(mode=\"local\") 查看项目、档位、最近会话与精简协作规则。"
      : "首次使用请先调用 codex_start(include_rules=true, mode=...)。模式自检：检查你当前可用工具——不能直接执行 Shell/终端命令传 mode=\"chat\"；能执行 Shell/终端命令但处于云端隔离容器（不可直读宿主机路径）传 mode=\"task\"；直接运行在宿主机本地工作区传 mode=\"local\"。后续严格遵循返回的 workflow_rules。";
    const server = new McpServer({name:"codex-remote-mcp",version:LOCAL_VERSION,icons:[{src:base+"/codex-remote.png",mimeType:"image/png",sizes:["512x512"]}]},{instructions});
    server.registerTool("codex_start",{
      description:"加载协作规则与状态，传 query、thread_id 或 limit 时仅查项目和会话。",
      inputSchema:{
        repo:z.string().trim().min(1).max(512).optional().describe("项目名或别名"),
        include_rules:z.boolean().default(true).describe("附协作规则"),
        mode:z.enum(["chat","task","local"]).default(defaultMode).describe("协作模式"),
        query:z.string().trim().min(1).max(200).optional().describe("标题子串，默认跨项目"),
        limit:z.number().int().min(1).max(50).optional().describe("项目或目录页大小，默认20"),
        thread_id:z.string().uuid().optional().describe("读历史，需 repo"),
        view:z.enum(["full","outline"]).optional().describe("正文或轮次目录"),
        cursor:z.string().min(1).max(2048).optional().describe("目录 next_cursor"),
        offset:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe("正文 next_offset"),
        last_turns:z.number().int().min(1).max(20).optional().describe("正文最近轮数"),
        anchor_turn_id:z.string().min(1).max(128).optional().describe("固定最近轮次窗口")
      },
      annotations:{title:"开始 Codex 协作",readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
    },async(input,extra)=>{
      const {repo,mode,include_rules,...lookup}=input;
      if(Object.values(lookup).some(value=>value!==undefined)){
        return safe(()=>getProject({repo,...lookup},extra.signal));
      }
      try {
        const result=await start({repo,mode,include_rules},extra.signal);
        const response={structuredContent:result,content:[{type:"text" as const,text:JSON.stringify(result)}]};
        if (Buffer.byteLength(JSON.stringify(response),"utf8")>126*1024) throw new Error("START_RESPONSE_TOO_LARGE");
        return response;
      } catch(err) {
        const code=err instanceof Error && /^(UNKNOWN_REPO|NO_COMPATIBLE_MODEL|EMPTY_WORKFLOW_RULES|WORKFLOW_RULES_OVER_10000|START_RESPONSE_TOO_LARGE)$/.test(err.message)
          ? err.message : "START_CONFIG_UNAVAILABLE";
        return {isError:true,content:[{type:"text",text:JSON.stringify({error:code})}]};
      }
    });
    registerTools(server,jobs,start,full,manage,bridgeRestart &&
      ((force,key)=>jobs.restartBridge(force,key,bridgeRestart,run=>afterHttpResponse(res,run))),
      localOnly ? undefined : media, localOnly, updater && bridgeRestart &&
        ((force,key)=>updater.request(jobs,bridgeRestart,force,key,run=>afterHttpResponse(res,run))));
    return server;
  }

  app.locals.handleLocalMcp = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const body = await readJsonBody(req);
      const server = buildMcpServer(true, true, res);
      const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
      res.on("close",()=>{void server.close().catch(()=>{});});
      await server.connect(transport);
      await transport.handleRequest(req,res,body);
    } catch (err) {
      const status = (err as {status?:number})?.status ?? 500;
      if (!res.headersSent) {
        res.writeHead(status, {"content-type":"application/json"}).end(JSON.stringify({error: status === 500 ? "internal_error" : "invalid_request"}));
      }
    }
  };

  app.get("/mcp/v1",(_req,res)=>{res.set("Allow","POST").sendStatus(405);});
  app.post("/mcp/v1",authorize,async(req,res)=>{
    if (req.headers.origin && req.headers.origin !== base) {res.sendStatus(403);return;}
    const server = buildMcpServer(Boolean(res.locals.fullGrant), false, res);
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.on("close",()=>{void server.close().catch(()=>{});});
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  });
  app.use((err: {status?:number},_req:express.Request,res:express.Response,next:express.NextFunction)=>{
    if (res.headersSent) return next(err);
    const status = err.status && err.status >= 400 && err.status <= 599 ? err.status : 500;
    res.status(status).json({error:status === 500 ? "internal_error" : "invalid_request"});
  });
  return app;
}
