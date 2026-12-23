import {modelCatalog,selectModel,type Selection} from "./models.js";
import path from "node:path";
import { realpathSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { profiles, rules, type RuleMode } from "./config.js";
import { projectRoot } from "./runtime.js";
import { directoryKey, exposedDirectory, isProjectlessDirectory, isProjectlessRepo, PROJECTLESS_REPO, projectCatalog, projectlessWorkspaceRoot, repoLabel, resolveProjectPath, wslPathVariants } from "./projects.js";
import { withAppServer, type Rpc } from "./stdio.js";
import type { GetAccountResponse } from "./generated/app-server-schema/v2/GetAccountResponse";
import type { ThreadListParams } from "./generated/app-server-schema/v2/ThreadListParams";
import type { ThreadListResponse } from "./generated/app-server-schema/v2/ThreadListResponse";

import type { ThreadReadResponse } from "./generated/app-server-schema/v2/ThreadReadResponse";

import type { ThreadTurnsListResponse } from "./generated/app-server-schema/v2/ThreadTurnsListResponse";
import type { Turn } from "./generated/app-server-schema/v2/Turn";
import type { ThreadItem } from "./generated/app-server-schema/v2/ThreadItem";

interface StartInput {repo?:string;include_rules?:boolean;mode?:RuleMode}
type Summary = {thread_id:string;title:string|null;repo:string;status:string;updated_at:string};
const runFile = promisify(execFile);
type Catalog = ReturnType<typeof projectCatalog>;
type Project = Catalog["projects"][number];

async function recentThreads(rpc:Pick<Rpc,"request">,projects:Project[],limit:number,catalog:Catalog,includeProjectless=false,searchTerm?:string):Promise<Summary[]> {
  const isolationRoot=includeProjectless && catalog.mode==="all" ? projectlessWorkspaceRoot() : undefined;
  const roots = new Map<string,string>();
  const dirs = new Set<string>();
  for (const project of projects) {
    const dir=path.resolve(project.path);
    try {
      const real=realpathSync.native(dir);
      if(!statSync(real).isDirectory())continue;
      const key=directoryKey(real);
      if(!roots.has(key))roots.set(key,project.name);
      for(const form of [dir,real]){
        dirs.add(form);
        if(process.platform==="win32"){
          for(const variant of [form,...wslPathVariants(form)]){
            dirs.add(variant);
            dirs.add(path.toNamespacedPath(variant));
          }
        }
      }
    } catch {continue;}
  }
  if(!dirs.size && !isolationRoot)return [];
  const results:Summary[]=[];
  const seen=new Set<string>();
  const needle=searchTerm?.trim().toLowerCase();
  let cursor:string|null=null;
  for(let page=0;page<(isolationRoot || needle ? 3 : 1);page++){
    const batch:ThreadListResponse=await rpc.request("thread/list",{
      ...(isolationRoot ? {cursor} : {cwd:[...dirs]}),
      ...(searchTerm?.trim() ? {searchTerm:searchTerm.trim()} : {}),
      sortKey:"updated_at",sortDirection:"desc",limit:isolationRoot || needle ? 50 : limit,useStateDbOnly:true,
      sourceKinds:["cli","vscode","exec","appServer","unknown"]
    } satisfies ThreadListParams);
    for(const t of batch.data){
      const repo=roots.get(directoryKey(t.cwd)) ??
        (isolationRoot && isProjectlessDirectory(t.cwd,catalog,isolationRoot) ? PROJECTLESS_REPO : undefined);
      if(!repo || seen.has(t.id))continue;
      if(needle && !(t.name ?? "").toLowerCase().includes(needle))continue;
      results.push({thread_id:t.id,title:t.name?.slice(0,200) ?? null,repo,status:t.status.type,
        updated_at:new Date(t.updatedAt*1000).toISOString()});
      seen.add(t.id);
      if(results.length===limit)return results;
    }
    if(!batch.nextCursor || batch.nextCursor===cursor)break;
    cursor=batch.nextCursor;
  }
  return results;
}

type MessageItem=Extract<ThreadItem,{type:"userMessage"|"agentMessage"}>;
const messagesIn=(turn:Turn)=>turn.items.filter((item):item is MessageItem=>item.type==="userMessage" || item.type==="agentMessage");
const messageText=(item:MessageItem)=>item.type==="agentMessage" ? item.text : item.content.filter(c=>c.type==="text").map(c=>c.text).join("\n");
function preview(item:MessageItem|undefined) {
  let result="", count=0;
  if(item)for(const char of messageText(item).trim().replace(/\s+/g," ")){
    if(count++===140)break;
    result+=char;
  }
  return result;
}
function outlineTurn(turn:Turn){
  const items=messagesIn(turn);
  return {turn_id:turn.id,turn_status:turn.status,
    user_preview:preview(items.find(item=>item.type==="userMessage")),
    assistant_preview:preview(items.findLast(item=>item.type==="agentMessage" && item.phase!=="commentary") ??
      items.findLast(item=>item.type==="agentMessage"))};
}

const pageChars=10000;
async function historyPage(turns:AsyncIterable<Turn>|Turn[],offset:number){
  const messages:{turn_id:string;turn_status:string;role:string;phase?:string;text:string}[]=[];
  let position=0, end=offset, pageFull=false;
  for await(const turn of turns) {
    for(const item of messagesIn(turn)) {
      const body=messageText(item), begin=Math.max(0,offset-position);
      position+=body.length;
      if(begin>=body.length)continue;
      if(pageFull)return {messages,next_offset:end};
      const remaining=pageChars-(end-offset);
      if(messages.length && body.length-begin>remaining){pageFull=true;continue;}
      const chunk=body.slice(begin,begin+remaining);
      let length=chunk.length;
      if(begin+length<body.length){
        const boundary=[...chunk.matchAll(/\r?\n\r?\n/g)].at(-1);
        if(boundary && boundary.index>length/2)length=boundary.index+boundary[0].length;
        else if(/[\uD800-\uDBFF]/.test(chunk.at(-1)??""))length--;
      }
      const text=chunk.slice(0,length);
      messages.push({turn_id:turn.id,turn_status:turn.status,role:item.type==="userMessage"?"user":"assistant",...(item.type==="agentMessage" && item.phase ? {phase:item.phase} : {}),text});
      end+=text.length;
      pageFull=begin+length<body.length || messages.length>=60 || end-offset>=pageChars;
    }
  }
  return {messages,next_offset:end<position?end:null};
}

interface ProjectInput {
  repo?:string;
  query?:string;
  limit?:number;
  thread_id?:string;
  view?:"full"|"outline";
  cursor?:string;
  offset?:number;
  last_turns?:number;
  anchor_turn_id?:string;
}
export function createGetProject(executable:string) {
  return async ({repo,query,limit=20,thread_id,view="full",cursor,offset=0,last_turns,anchor_turn_id}:ProjectInput,signal?:AbortSignal)=>{
    const catalog=projectCatalog();
    if (!repo && !query) throw new Error("UNKNOWN_REPO");
    if (thread_id && (!repo || query !== undefined)) throw new Error(!repo ? "UNKNOWN_REPO" : "INVALID_PROJECT_VIEW");
    if (!repo && query) {
      if (view === "outline" || cursor !== undefined || offset || last_turns || anchor_turn_id) throw new Error("INVALID_PROJECT_VIEW");
      const warnings:string[]=[];
      const recent_threads=await withAppServer(executable,process.cwd(),signal,10000,
        rpc=>recentThreads(rpc,catalog.projects,limit,catalog,catalog.mode==="all",query)).catch(()=>{warnings.push("THREAD_LIST_UNAVAILABLE");return [];});
      return {query,recent_threads,warnings};
    }
    const projectless=isProjectlessRepo(repo!,catalog);
    const project=catalog.byName.get(repoLabel(repo!));
    if (!project && !projectless) throw new Error("UNKNOWN_REPO");
    if ((view==="outline" && (!thread_id || offset || last_turns || anchor_turn_id)) ||
      (cursor!==undefined && view!=="outline"))throw new Error("INVALID_PROJECT_VIEW");
    const {name,aliases,note}=project ?? {name:PROJECTLESS_REPO,aliases:[],note:"Codex App 无项目隔离会话（仅支持按会话查看与续接）"};
    const cwd=projectless ? process.cwd() : await resolveProjectPath(repo);
    if (thread_id) {
      return withAppServer(executable,cwd,signal,30000,async rpc=>{
        const metadata=await rpc.request<ThreadReadResponse>("thread/read",{threadId:thread_id,includeTurns:false});
        const root=metadata.thread.cwd;
        if (!(projectless ? isProjectlessDirectory(root) : exposedDirectory(root,cwd))) throw new Error("THREAD_PROJECT_MISMATCH");
        const title=metadata.thread.name?.slice(0,512)??null;
        if(view==="outline"){
          const page=await rpc.request<ThreadTurnsListResponse>("thread/turns/list",{
            threadId:thread_id,limit,sortDirection:"desc",itemsView:"full",cursor
          });
          return {name,thread_id,title,turns:page.data.map(outlineTurn),next_cursor:page.nextCursor};
        }
        // Stream full views oldest first. Only a bounded tail needs reversing.
        async function* pages(){
          let cursor:string|null=null;
          const seen=new Set<string>();
          do {
            const page:ThreadTurnsListResponse=await rpc.request("thread/turns/list",{
              threadId:thread_id,limit:anchor_turn_id ? 20 : last_turns??20,
              sortDirection:last_turns?"desc":"asc",itemsView:"full",cursor
            });
            yield* page.data;
            cursor=page.nextCursor;
            if(cursor && seen.has(cursor))throw Error("INVALID_HISTORY_CURSOR");
            if(cursor)seen.add(cursor);
          } while(cursor);
        }
        if(!last_turns)return {name,thread_id,title,...await historyPage(pages(),offset)};
        const window:Turn[]=[];
        for await(const turn of pages()){
          if(!window.length && anchor_turn_id && turn.id!==anchor_turn_id)continue;
          window.push(turn);
          if(window.length===last_turns)break;
        }
        if(anchor_turn_id && !window.length)throw new Error("UNKNOWN_TURN");
        const anchor=window[0]?.id;
        return {name,thread_id,title,anchor_turn_id:anchor,...await historyPage(window.reverse(),offset)};
      });
    }
    const warnings:string[]=[];
    const recent_threads=await withAppServer(executable,process.cwd(),signal,10000,
      rpc=>recentThreads(rpc,project ? [{...project,path:cwd}] : [],limit,catalog,projectless,query)).catch(()=>{warnings.push("THREAD_LIST_UNAVAILABLE");return [];});
    return {name,aliases,note,...(query ? {query} : {}),recent_threads,warnings};
  };
}
export type ProjectTool = ReturnType<typeof createGetProject>;
export function createStart(executable:string,readNotices:(mode?:RuleMode)=>{code:string;message:string}[]=()=>[]) {
  return async (input:StartInput,signal?:AbortSignal,localOnly=false) => {
    const catalog=projectCatalog();
    const {projects,byName,warning}=catalog;
    const projectless=input.repo!==undefined && isProjectlessRepo(input.repo,catalog);
    const selected = input.repo === undefined ? undefined : byName.get(repoLabel(input.repo));
    if (input.repo !== undefined && !selected && !projectless) throw new Error("UNKNOWN_REPO");
    const mode:RuleMode = input.mode ?? "chat";
    // Snapshot cached notices; a missing manifest is fetched in the background.
    const config=profiles(),pending=readNotices(mode);
    let models:Awaited<ReturnType<typeof modelCatalog>>=[];
    const result = {
      ...(pending.length ? {notices:pending} : {}),
      ...(input.include_rules === false ? {} : {mode,workflow_rules:rules(mode)}),
      repos:projects.map(({name,aliases,note})=>({name,...(aliases.length?{aliases}:{}),...(note?{note}:{})})),
      profiles:{} as Record<string,Selection>,
      recent_threads:[] as Summary[],
      runtime:{
        cli_version:null as string|null,app_server:"unavailable",
        account:null as {type:string;plan?:string}|null,
        ...(localOnly ? {ctl_script:path.join(projectRoot,"dist","cli-ctl.js")} : {})
      },
      warnings:(warning ? [warning] : []) as string[]
    };
    const version = runFile(executable,["--version"],{windowsHide:true,timeout:4000,maxBuffer:4096,signal})
      .then(({stdout})=>{result.runtime.cli_version=/\bcodex-cli\s+([\w.+-]+)/.exec(stdout)?.[1] ?? null;})
      .catch(()=>{result.warnings.push("CLI_VERSION_UNAVAILABLE");});
    try {
      await withAppServer(executable,process.cwd(),signal,10000,async({request})=>{
        result.runtime.app_server="reachable";
        const listing=modelCatalog(executable,process.cwd(),signal,{request});
        const account = request<GetAccountResponse>("account/read",{refreshToken:false}).then(({account:a})=>{
          result.runtime.account=a ? {type:a.type,...(a.type==="chatgpt"?{plan:a.planType}:{})} : {type:"signed_out"};
        }).catch(()=>{result.warnings.push("ACCOUNT_UNAVAILABLE");});
        const threads=recentThreads({request},projectless ? [] : selected ? [selected] : projects,input.repo ? 10 : 5,catalog,!selected)
          .catch(()=>{result.warnings.push("THREAD_LIST_UNAVAILABLE");return [];});
        [models,result.recent_threads]=await Promise.all([listing,threads,account]);
      });
    } catch {result.warnings.push("APP_SERVER_UNAVAILABLE");}
    await version;
    result.profiles=Object.fromEntries(Object.entries(config).map(([name,profile])=>[name,selectModel(profile,models)]));
    return result;
  };
}
export type StartTool = ReturnType<typeof createStart>;

