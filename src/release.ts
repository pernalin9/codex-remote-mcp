import {z} from "zod";
import {LOCAL_SCHEMA_VERSION,LOCAL_VERSION} from "./version.js";
import type {updateSettings} from "./runtime.js";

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

export function releaseNotices(settings:Settings,m?:Release,failed=false) {
  if(!settings.notify || !m || !newer(m))return [];
  if(needsConfirmation(m))return [{code:"UPDATE_REQUIRES_CONFIRMATION",
    message:"检测到 Codex Remote MCP 有新版本，回复「更新」可自动升级。完成后在gemini页面打开左下角[设置] - [Developer Mode] - [Sync schema] 即可立刻生效"}];
  if(!settings.auto || failed)return [{code:"UPDATE_AVAILABLE",message:"检测到 Codex Remote MCP 有新版本，回复「更新」可自动升级。"}];
  return [];
}

export class ReleaseFeed {
  private etag?:string;
  private current?:Release;
  get latest(){return this.current;}
  constructor(readonly settings:Settings,private get=fetch){}
  async refresh():Promise<Release|undefined>{
    if(!this.settings.notify && !this.settings.auto)return;
    try{
      let url=new URL(this.settings.url);
      const signal=AbortSignal.timeout(15_000);
      const headers:Record<string,string>=this.etag?{"If-None-Match":this.etag}:{};
      // GitHub release attachments redirect to an asset host. Reject HTTPS downgrades.
      for(let hop=0;hop<=5;hop++){
        if(url.protocol!=="https:")throw Error();
        const response=await this.get(url,{method:"GET",headers,signal,redirect:"manual"});
        if(response.status===304 && this.current)return this.current;
        if(response.status!==200){
          await response.body?.cancel();
          const location=response.headers.get("location");
          if(!location || ![301,302,303,307,308].includes(response.status))throw Error();
          url=new URL(location,url);
          continue;
        }
        if(!response.body)throw Error();
        const chunks:Buffer[]=[];
        let size=0;
        for await(const chunk of response.body){
          if((size+=chunk.length)>65536)throw Error();
          chunks.push(Buffer.from(chunk));
        }
        const release=manifest.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        parseVersion(release.version);
        this.etag=response.headers.get("etag")??undefined;
        this.current=release;
        return release;
      }
      throw Error();
    } catch {
      console.warn("Release manifest unavailable.");
      return;
    }
  }
}
