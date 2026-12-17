import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {promisify} from "node:util";
import type {Jobs,BridgeRestartOps} from "./jobs.js";
import {ReleaseFeed,needsConfirmation,needsSync,newer,releaseNotices,type Release} from "./release.js";
import type {RuleMode} from "./config.js";
import {projectRoot,updateSettings} from "./runtime.js";
import {LOCAL_VERSION} from "./version.js";

export const UPDATE_INTERVAL_MS=6*60*60*1000;
export const UPDATE_RETRY_DELAYS_MS=[30_000,30_000,300_000] as const;
const run=promisify(execFile);
const install=["install","--no-audit","--no-fund"];
const build=["run","build"];

export function updateResult(status:string,message:string,release?:Release) {
  return {status,scope:"update" as const,from_version:LOCAL_VERSION,to_version:release?.version??LOCAL_VERSION,
    requires_schema_sync:status==="restarting" && !!release && needsSync(release),message};
}
export type UpdateResult=ReturnType<typeof updateResult>;

export async function installRelease(feed:ReleaseFeed,preflight:()=>Promise<void>,automatic=false,
  cwd=projectRoot,npm=async(args:string[])=>{
    const windows=process.platform==="win32";
    await run(windows?"cmd.exe":"npm",windows?["/d","/s","/c","npm.cmd",...args]:args,
      {cwd,windowsHide:true,timeout:300_000,maxBuffer:4*1024*1024});
  }):Promise<UpdateResult>{
  const git=async(...args:string[])=>(await run("git",args,{
    cwd,windowsHide:true,timeout:90_000,env:{...process.env,GIT_TERMINAL_PROMPT:"0"}
  })).stdout.trim();
  const hash=async()=>createHash("sha256").update(await readFile(path.join(cwd,"package-lock.json"))).digest("hex");
  const dirty=()=>updateResult("DIRTY_WORKTREE","工作区有未提交的更改，已停止更新。",feed.latest);
  let prevCommit:string,branch:string,before:string;
  try {
    if(await git("rev-parse","--is-inside-work-tree")!=="true" || await git("rev-parse","--show-prefix"))throw Error();
    if(await git("status","--porcelain"))return dirty();
    prevCommit=await git("rev-parse","--verify","HEAD^{commit}");
    branch=await git("branch","--show-current");
  } catch {return updateResult("NOT_GIT_REPO","请在 Git 仓库根目录安装桥接。",feed.latest);}
  if(!branch)return updateResult("DETACHED_HEAD","请先切换到可快进的本地分支。",feed.latest);
  try {before=await hash();}
  catch {return updateResult("LOCKFILE_UNAVAILABLE","无法读取 package-lock.json。",feed.latest);}
  const release=await feed.refresh();
  if(!release)return updateResult("MANIFEST_UNAVAILABLE","无法获取有效的 Release 清单。");
  if(!newer(release))return updateResult("up_to_date","当前已是最新版本。");
  // Recheck eligibility against the fresh manifest, even if the scheduled check was compatible.
  if(automatic && needsConfirmation(release))return updateResult("confirmation_required","此版本需要确认。",release);

  let changed=false,merged=false,target="",stage="FETCH_FAILED";
  const unchanged=async()=>await git("rev-parse","HEAD")===prevCommit &&
    await git("branch","--show-current")===branch && !await git("status","--porcelain");
  try {
    if(!await unchanged())return dirty();
    await git("fetch","origin","--tags");
    stage="INVALID_RELEASE_TAG";
    const ref="refs/tags/"+release.tag;
    const tag=await git("rev-parse","--verify",ref);
    if(await git("ls-remote","--refs","origin",ref)!==tag+"\t"+ref)throw Error();
    target=await git("rev-parse","--verify",ref+"^{commit}");
    if(JSON.parse(await git("show",target+":package.json")).version!==release.version)throw Error();
    stage="NON_FAST_FORWARD";
    await git("merge-base","--is-ancestor",prevCommit,target);
    if(!await unchanged())return dirty();
    await git("merge","--ff-only","--no-overwrite-ignore",target);
    merged=true;
    stage="INSTALL_FAILED";
    changed=await hash()!==before;
    if(changed)await npm(install);
    stage="BUILD_FAILED";
    await npm(build);
    stage="PREFLIGHT_FAILED";
    await preflight();
    return updateResult("restarting","更新预检通过，正在重启桥接。",release);
  } catch {
    if(!merged){
      if(!await unchanged().catch(()=>false))return dirty();
      return updateResult(stage,"更新未开始或前置检查失败，当前版本未变更。",release);
    }
    const stillControlled=await git("branch","--show-current").catch(()=>"")===branch &&
      await git("rev-parse","HEAD").catch(()=>"")===target &&
      !(await git("status","--porcelain").catch(()=>"dirty"));
    if(!stillControlled){
      return updateResult("ROLLBACK_SKIPPED","更新失败，但检测到本地工作区或分支已被修改，为避免覆盖改动已停止自动回滚，请手动恢复仓库状态。",release);
    }
    try{
      await git("reset","--hard",prevCommit);
      let restored=true;
      if(changed)await npm(install).catch(()=>{restored=false;});
      await npm(build);
      if(!restored)throw Error("RESTORE_INSTALL_FAILED");
    }catch{
      return updateResult("ROLLBACK_FAILED","更新失败，旧版本恢复未完成，请检查本地仓库和构建。",release);
    }
    return updateResult(stage,"更新失败，已回滚到原版本。",release);
  }
}

export class Updater {
  private timer?:NodeJS.Timeout;
  private retry?:NodeJS.Timeout;
  private idleRetry?:NodeJS.Timeout;
  private checking=false;
  private nextPull=0;
  private onRelease?:()=>void;
  private failed?:{version:string;until:number;reason?:string};
  private stopped=false;
  constructor(readonly feed=new ReleaseFeed(updateSettings()),private installUpdate=installRelease){}

  private get enabled(){
    return !this.stopped && (this.feed.settings.notify || this.feed.settings.auto);
  }

  notices=(mode:RuleMode="chat")=>{
    const latest=this.feed.latest;
    if(this.enabled && !latest && !this.checking && Date.now()>=this.nextPull){
      this.nextPull=Date.now()+5*60_000;
      queueMicrotask(()=>this.check());
    }
    const failedState=this.failed && this.failed.version===latest?.version ? (this.failed.reason ?? true) : false;
    return releaseNotices(this.feed.settings,latest,failedState,mode);
  };

  start(jobs:Jobs,ops:BridgeRestartOps){
    if(!this.enabled || this.timer)return;
    this.onRelease=()=>this.schedule(jobs,ops);
    this.check();
    this.timer=setInterval(()=>this.check(),UPDATE_INTERVAL_MS);
    this.timer.unref();
  }

  private check(){
    if(!this.enabled || this.checking)return;
    this.checking=true;
    void this.round(0);
  }

  private async round(index:number){
    const release=await this.feed.refresh().catch(()=>undefined);
    if(this.stopped)return;
    const delay=UPDATE_RETRY_DELAYS_MS[index];
    if(!release && delay!==undefined){
      console.warn("Release probe round "+(index+1)+" failed; retry in "+delay+" ms.");
      this.retry=setTimeout(()=>{this.retry=undefined;void this.round(index+1);},delay);
      this.retry.unref();
      return;
    }
    this.checking=false;
    if(release)this.onRelease?.();
    else{
      this.nextPull=Date.now()+5*60_000;
      console.warn("Release probe round "+(index+1)+" failed; cancelling this probe.");
    }
  }

  stop(){
    this.stopped=true;
    clearInterval(this.timer);
    clearTimeout(this.retry);
    clearTimeout(this.idleRetry);
  }
  private schedule(jobs:Jobs,ops:BridgeRestartOps) {
    clearTimeout(this.idleRetry);
    const m=this.feed.latest;
    if(this.stopped || !this.feed.settings.auto || !m || !newer(m) || needsConfirmation(m))return;
    if(this.failed?.version===m.version && Date.now()<this.failed.until)return;
    if(!jobs.idle()){
      this.idleRetry=setTimeout(()=>this.schedule(jobs,ops),30_000);
      this.idleRetry.unref();
      return;
    }
    const failed=(reason?:string)=>{
      this.failed={version:m.version,until:Date.now()+UPDATE_INTERVAL_MS,reason};
      console.warn("Automatic update deferred for "+m.version+(reason?" ("+reason+")":""));
    };
    void this.request(jobs,ops,false,undefined,queueMicrotask,true).then(result=>{
      if(!["restarting","up_to_date","confirmation_required"].includes(result.status))failed(result.status);
    },()=>failed());
  }
  request(jobs:Jobs,ops:BridgeRestartOps,force:boolean,key:string|undefined,
    afterResponse:(run:()=>void)=>void,automatic=false){
    if(!this.feed.settings.auto && !this.feed.settings.notify){
      return Promise.resolve(updateResult("UPDATES_DISABLED","自动更新和更新提醒均已关闭。"));
    }
    return jobs.restartBridge(force,key,ops,afterResponse,
      ()=>this.installUpdate(this.feed,ops.preflight,automatic));
  }
}
