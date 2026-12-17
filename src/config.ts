import { closeSync, fstatSync, openSync, readFileSync, renameSync, lstatSync } from "node:fs";
import { z } from "zod";

export function hotFile<T>(file: URL, parse: (input: string)=>T, maxBytes = 128 * 1024) {
  let cached: { key: string; value: T } | undefined;
  return () => {
    let fd: number;
    try {
      fd = openSync(file,"r");
    } catch (error) {
      cached = undefined;
      throw error;
    }
    try {
      const stat = fstatSync(fd,{bigint:true});
      if (!stat.isFile() || stat.size > BigInt(maxBytes)) throw new Error("CONFIG_TOO_LARGE: "+file.pathname.split("/").at(-1));
      const key = [stat.ino,stat.mtimeNs,stat.ctimeNs,stat.size].join(":");
      if (cached?.key === key) return cached.value;
      const value = parse(readFileSync(fd,"utf8"));
      cached = {key,value};
      return value;
    } finally { closeSync(fd); }
  };
}
export type RuleMode = "chat" | "task" | "local";
const MODE_BLOCK_RE = /<!--\s*@mode:\s*([a-z,\s]+?)\s*-->([\s\S]*?)<!--\s*@mode:\s*end\s*-->/gi;

export function sliceByMode(raw: string, mode: RuleMode): string {
  if (!/<!--\s*@mode:/i.test(raw)) return raw;
  const sliced = raw.replace(MODE_BLOCK_RE, (_match, modes: string, body: string) => {
    const list = modes.split(",").map(m => m.trim().toLowerCase()).filter(Boolean);
    return list.includes(mode) ? body.trim() : "";
  });
  return sliced.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export function parseRules(raw: string) {
  if (!raw.trim()) throw new Error("EMPTY_WORKFLOW_RULES");
  if ([...raw].length > 10000) throw new Error("WORKFLOW_RULES_OVER_10000");
  return raw;
}

const userRulesHeading = "# 以下为用户自定义规则";
const systemRules = hotFile(new URL("../config/gemini-instructions.md",import.meta.url),raw=>raw,40000);
const userRules = hotFile(new URL("../config/user-instructions.md",import.meta.url),raw=>raw);

export function readWorkflowRules(mode: RuleMode = "chat") {
  const system = parseRules(sliceByMode(systemRules(), mode));
  let user = "";
  try {
    user = sliceByMode(userRules(), mode).replace(/<!--\s*本文件为个人自定义协作规则[\s\S]*?-->\r?\n?/g, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const userContent = user.trimStart();
  if (!userContent) return {text:system,userLoaded:false};

  const separator = userContent.startsWith(userRulesHeading) ? "\n\n" : "\n\n"+userRulesHeading+"\n\n";
  return {text:parseRules(system+separator+user),userLoaded:true};
}

export const rules = (mode: RuleMode = "chat") => readWorkflowRules(mode).text;
const builtin=["default","coding","probe","review","deep_review"];
const candidate=z.object({
  model:z.string().trim().min(1),reasoningEffort:z.enum(["low","medium","high","xhigh"])
}).strict();
const profile=candidate.extend({fallbacks:z.array(candidate).optional()});
export type Profile=z.infer<typeof profile>;
const profileName=z.string().min(1).refine(name=>name===name.trim() && name!=="__proto__");
const defaults=hotFile(new URL("../config/profiles.default.json",import.meta.url),raw=>
  z.record(profileName,profile).refine(entries=>builtin.every(name=>entries[name]?.fallbacks)).parse(JSON.parse(raw)));
const overrideFile=new URL("../config/profiles.json",import.meta.url);
const readOverrides=hotFile(overrideFile,raw=>z.record(profileName,profile.partial()).parse(JSON.parse(raw)));

function overrides():Record<string,Partial<Profile>> {
  try {return readOverrides();}
  catch(error){
    if((error as NodeJS.ErrnoException).code==="ENOENT")return {};
    throw error;
  }
}
function mergeProfiles(local:ReturnType<typeof overrides>) {
  const result={...defaults()};
  for(const [name,fields] of Object.entries(local)){
    result[name]=profile.parse({...result[name],...fields});
  }
  return result;
}
export const profiles=()=>mergeProfiles(overrides());

// Only the production entry point runs the migration, after acquiring the instance lock.
export function archiveLegacyFullProfiles() {
  const local=overrides();
  mergeProfiles(local);
  if(!builtin.every(name=>local[name]?.model))return;
  let backup=new URL("profiles.json.bak",overrideFile);
  let stamp=Date.now();
  while(lstatSync(backup,{throwIfNoEntry:false})){
    backup=new URL(`profiles.json.${stamp++}.bak`,overrideFile);
  }
  renameSync(overrideFile,backup);
  console.info("Archived legacy profiles as "+backup.pathname.split("/").at(-1));
}

