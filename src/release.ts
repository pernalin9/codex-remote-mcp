import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import {isIP} from "node:net";
import {Readable,type Duplex} from "node:stream";
import {createProxyResolver} from "./release-proxy.js";
import {z} from "zod";
import {LOCAL_SCHEMA_VERSION,LOCAL_VERSION} from "./version.js";
import type {updateSettings} from "./runtime.js";
import type {RuleMode} from "./config.js";

const semver=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function parseVersion(value:string) {
  const parts=semver.exec(value);
  const pre=parts?.[4]?.split(".")??[];
  if(!parts || pre.some(p=>/^0\d+$/.test(p)))throw Error("INVALID_VERSION");
  return {core:parts.slice(1,4).map(BigInt),pre};
}

export function compareVersions(left:string,right:string) {
  const a=parseVersion(left),b=parseVersion(right);
  for(let i=0;i<3;i++)if(a.core[i]!==b.core[i])return a.core[i]>b.core[i]?1:-1;
  if(!a.pre.length || !b.pre.length)return Math.sign(b.pre.length-a.pre.length);
  for(let i=0;i<Math.min(a.pre.length,b.pre.length);i++){
    const x=a.pre[i],y=b.pre[i];
    if(x===y)continue;
    const nx=/^\d+$/.test(x),ny=/^\d+$/.test(y);
    if(nx!==ny)return nx?-1:1;
    return nx ? (BigInt(x)>BigInt(y)?1:-1) : (x>y?1:-1);
  }
  return Math.sign(a.pre.length-b.pre.length);
}

const manifest=z.object({
  version:z.string().max(128),tag:z.string(),schemaVersion:z.number().int().nonnegative().safe(),
  requiresMigration:z.boolean(),summary:z.string()
}).refine(m=>m.tag==="v"+m.version);
export type Release=z.infer<typeof manifest>;
export type Settings=ReturnType<typeof updateSettings>;
export const newer=(m:Release)=>compareVersions(m.version,LOCAL_VERSION)>0;
export const needsSync=(m:Release)=>m.schemaVersion>LOCAL_SCHEMA_VERSION;
export const needsConfirmation=(m:Release)=>needsSync(m)||m.requiresMigration;

const localChangePauseCodes=new Set(["DIRTY_WORKTREE","NON_FAST_FORWARD","DETACHED_HEAD"]);

export function releaseNotices(settings:Settings,m?:Release,failed:boolean|string=false,mode:RuleMode="chat") {
  if(!settings.notify || !m || !newer(m))return [];
  if(typeof failed==="string" && localChangePauseCodes.has(failed)){
    return [{code:"UPDATE_PAUSED_LOCAL_CHANGES",
      message:"检测到 Codex Remote MCP 有新版本，但本地代码存在未提交改动或自定义提交，已暂停自动更新（如需升级请手动合并）。"}];
  }
  if(needsSync(m)){
    return [{code:"UPDATE_REQUIRES_CONFIRMATION",
      message:mode==="local"
        ? "检测到 Codex Remote MCP 有新版本（含工具参数变更），回复「更新」可自动升级。完成后请刷新或重连本地 MCP 客户端以同步最新工具定义。"
        : "检测到 Codex Remote MCP 有新版本，回复「更新」可自动升级。完成后在gemini页面打开左下角[设置] - [Developer Mode] - [Sync schema] 即可立刻生效"}];
  }
  if(m.requiresMigration){
    return [{code:"UPDATE_REQUIRES_CONFIRMATION",
      message:mode==="local"
        ? "检测到 Codex Remote MCP 有新版本（涉及配置迁移），回复「更新」可确认升级。"
        : "检测到 Codex Remote MCP 有新版本（涉及配置迁移），回复「更新」可确认升级，升级后无需 Sync schema。"}];
  }
  if(!settings.auto || Boolean(failed))return [{code:"UPDATE_AVAILABLE",message:"检测到 Codex Remote MCP 有新版本，回复「更新」可自动升级。"}];
  return [];
}

type Transport=(url:URL,init:{method:"GET";headers:Record<string,string>;signal:AbortSignal;redirect:"manual"},proxy?:URL)=>Promise<Response>;
type ResolveProxy=(url:URL)=>Promise<URL|undefined>|URL|undefined;
const systemProxy=createProxyResolver();

class ProbeError extends Error {}
function reason(error:unknown,signal:AbortSignal){
  if(signal.aborted || (error instanceof Error && ["TimeoutError","AbortError"].includes(error.name)))return "timeout";
  if(error instanceof ProbeError)return error.message;
  const code=(error as NodeJS.ErrnoException)?.code;
  return code && /^(?:ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT)$/.test(code)
    ? code:"network_error";
}

function tunnel(url:URL,proxy:URL,signal:AbortSignal){
  return new Promise<Duplex>((resolve,reject)=>{
    const authority=url.hostname+":"+(url.port||443);
    const headers:Record<string,string>={Host:authority};
    if(proxy.username || proxy.password){
      const auth=decodeURIComponent(proxy.username)+":"+decodeURIComponent(proxy.password);
      headers["Proxy-Authorization"]="Basic "+Buffer.from(auth).toString("base64");
    }
    const request=proxy.protocol==="https:"?https.request:http.request;
    // Pass only the endpoint; proxy credentials never become origin headers.
    const req=request(proxy.origin,{method:"CONNECT",path:authority,agent:false,headers,signal});
    req.once("error",reject);
    req.once("connect",(res,socket,head)=>{
      if(res.statusCode!==200 || head.length){
        socket.destroy();
        reject(new ProbeError("CONNECT HTTP "+res.statusCode));
      }else resolve(socket);
    });
    req.end();
  });
}

const getManifest:Transport=async(url,{signal,headers},proxy)=>{
  const socket=proxy?await tunnel(url,proxy,signal):undefined;
  const agent=socket?new https.Agent({keepAlive:false}):false;
  const host=url.hostname.replace(/^\[|\]$/g,"");
  const servername=isIP(host)?"":host;
  if(agent && socket)agent.createConnection=()=>tls.connect({socket,host,servername});
  try{
    signal.throwIfAborted();
    const res=await new Promise<http.IncomingMessage>((resolve,reject)=>{
      https.get(url,{agent,signal,headers,servername},resolve).once("error",reject);
    });
    const responseHeaders=new Headers();
    if(res.headers.location)responseHeaders.set("location",res.headers.location);
    if(res.headers.etag)responseHeaders.set("etag",res.headers.etag);
    if(res.statusCode!==200){
      res.destroy();
      return new Response(null,{status:res.statusCode,headers:responseHeaders});
    }
    return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>,{headers:responseHeaders});
  }catch(error){
    socket?.destroy();
    throw error;
  }
};

export class ReleaseFeed {
  private etag?:string;
  private current?:Release;
  private pending?:Promise<Release|undefined>;
  get latest(){return this.current;}
  constructor(readonly settings:Settings,private get:Transport=getManifest,
    private resolveProxy:ResolveProxy=get===getManifest?systemProxy:()=>undefined){}

  refresh():Promise<Release|undefined>{
    if(!this.settings.notify && !this.settings.auto)return Promise.resolve(undefined);
    return this.pending??=this.probe().finally(()=>{this.pending=undefined;});
  }

  private async probe(){
    let url:URL;
    try{
      url=new URL(this.settings.url);
      if(url.protocol!=="https:" || url.username || url.password)throw Error();
    }catch{
      console.warn("Release manifest direct: invalid_url");
      return;
    }
    let proxy:URL|undefined;
    try{proxy=await this.resolveProxy(url);}catch{/* Fall back to a direct request. */}
    const state={usedProxy:Boolean(proxy)};
    {
      const signal=AbortSignal.timeout(15_000);
      try{return await this.download(url,proxy,false,signal,state);}
      catch(error){console.warn("Release manifest "+(state.usedProxy?"proxy":"direct")+": "+reason(error,signal));}
    }
    if(state.usedProxy){
      const signal=AbortSignal.timeout(15_000);
      try{return await this.download(url,undefined,true,signal,state);}
      catch(error){console.warn("Release manifest direct: "+reason(error,signal));}
    }
  }

  private async download(url:URL,initialProxy:URL|undefined,forceDirect:boolean,signal:AbortSignal,state:{usedProxy:boolean}){
    const headers:Record<string,string>=this.etag?{"If-None-Match":this.etag}:{};
    for(let hop=0;hop<=5;hop++){
      if(url.protocol!=="https:" || url.username || url.password)throw new ProbeError("invalid_redirect");
      // A redirect may cross a NO_PROXY boundary in either direction. A direct fallback stays direct.
      const route=forceDirect?undefined:hop?await Promise.resolve().then(()=>this.resolveProxy(url)).catch(()=>undefined):initialProxy;
      if(route)state.usedProxy=true;
      const response=await this.get(url,{method:"GET",headers,signal,redirect:"manual"},route);
      if(response.status===304 && this.current)return this.current;
      if(response.status!==200){
        await response.body?.cancel();
        const location=response.headers.get("location");
        if(!location || ![301,302,303,307,308].includes(response.status))throw new ProbeError("HTTP "+response.status);
        try{url=new URL(location,url);}catch{throw new ProbeError("invalid_redirect");}
        continue;
      }
      if(!response.body)throw new ProbeError("invalid_manifest");
      const chunks:Buffer[]=[];
      let size=0;
      for await(const chunk of response.body){
        if((size+=chunk.length)>65536)throw new ProbeError("manifest_too_large");
        chunks.push(Buffer.from(chunk));
      }
      let release:Release;
      try{
        release=manifest.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        parseVersion(release.version);
      }catch{throw new ProbeError("invalid_manifest");}
      this.etag=response.headers.get("etag")??undefined;
      this.current=release;
      return release;
    }
    throw new ProbeError("too_many_redirects");
  }
}
