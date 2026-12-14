import {execFile} from "node:child_process";
import {isIP} from "node:net";
import {promisify} from "node:util";

const run=promisify(execFile);
async function querySystem(platform:NodeJS.Platform){
  const options={windowsHide:true,timeout:2_000,maxBuffer:256*1024};
  if(platform==="win32")return (await run("reg.exe",["query",
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],options)).stdout;
  if(platform==="darwin")return (await run("/usr/sbin/scutil",["--proxy"],options)).stdout;
  return "";
}

function windowsSettings(raw:string){
  const field=(key:string)=>raw.match(new RegExp("^\\s*"+key+"[ \\t]+REG_\\w+[ \\t]+(.*)$","im"))?.[1].trim();
  if(Number(field("ProxyEnable"))!==1)return;
  const server=field("ProxyServer")??"";
  const protocol=(name:string)=>server.match(new RegExp("(?:^|;)\\s*"+name+"\\s*=\\s*([^;]+)","i"))?.[1].trim();
  return {server:protocol("https")??protocol("http")??(/^\w+\s*=/.test(server)?"":server),
    except:field("ProxyOverride")??""};
}

function macSettings(raw:string){
  const field=(key:string)=>raw.match(new RegExp("^\\s*"+key+"\\s*:[ \\t]*(.*)$","im"))?.[1].trim();
  for(const protocol of ["HTTPS","HTTP"]){
    const host=field(protocol+"Proxy"),port=field(protocol+"Port");
    if(field(protocol+"Enable")!=="1" || !host || !port)continue;
    const list=raw.match(/ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/)?.[1]??"";
    const except=Array.from(list.matchAll(/^\s*\d+\s*:\s*(.+)$/gm),m=>m[1].trim()).join(",");
    return {server:(isIP(host)===6?"["+host+"]":host)+":"+port,except};
  }
}

const bare=(host:string)=>host.replace(/^\[|\]$/g,"").replace(/\.$/,"").toLowerCase();
function bypass(url:URL,list:string,system=false){
  const host=bare(url.hostname);
  return list.split(/[,;\s]+/).some(entry=>{
    if(!entry)return false;
    const match=/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry);
    if(match?.[2] && match[2]!== (url.port||"443"))return false;
    const rule=bare(match?.[1]??entry);
    if(rule==="*")return true;
    if(system && rule==="<local>")return !host.includes(".") && !isIP(host);
    if(system && rule.includes("*")){
      const pattern=rule.split("*").map(s=>s.replace(/[.*+?^$()|[\]{}\\]/g,"\\$&")).join(".*");
      return new RegExp("^"+pattern+"$").test(host);
    }
    const domain=rule.replace(/^\*?\./,"");
    return host===domain || (!isIP(host) && !isIP(domain) && (!system || rule.startsWith(".")) && host.endsWith("."+domain));
  });
}

function proxyUrl(server?:string){
  if(!server)return;
  try{
    const url=new URL(server.includes("://")?server:"http://"+server);
    if(url.protocol==="http:" || url.protocol==="https:")return url;
  }catch{/* A malformed proxy is not a usable route. */}
}

export function createProxyResolver(env:NodeJS.ProcessEnv=process.env,platform=process.platform,query=querySystem){
  let cache:{until:number;value:Promise<ReturnType<typeof windowsSettings>>}|undefined;
  return async(url:URL)=>{
    if(bypass(url,env.NO_PROXY||env.no_proxy||""))return;
    const server=[env.HTTPS_PROXY,env.https_proxy,env.HTTP_PROXY,env.http_proxy].find(v=>v?.trim());
    if(server)return proxyUrl(server.trim());
    if(platform!=="win32" && platform!=="darwin")return;
    if(!cache || Date.now()>=cache.until){
      const value=query(platform).then(platform==="win32"?windowsSettings:macSettings).catch(()=>undefined);
      cache={until:Date.now()+60_000,value};
    }
    const config=await cache.value;
    if(config && !bypass(url,config.except,true))return proxyUrl(config.server);
  };
}
