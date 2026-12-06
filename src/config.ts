import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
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
  return sliced.replace(/\n{3,}/g, "\n\n").trim() + "\n";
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
    user = sliceByMode(userRules(), mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const userContent = user.trimStart();
  if (!userContent) return {text:system,userLoaded:false};

  const separator = userContent.startsWith(userRulesHeading) ? "\n\n" : "\n\n"+userRulesHeading+"\n\n";
  return {text:parseRules(system+separator+user),userLoaded:true};
}

export const rules = (mode: RuleMode = "chat") => readWorkflowRules(mode).text;
const profile = z.object({model:z.string().min(1),reasoningEffort:z.enum(["low","medium","high","xhigh"])});
export const profiles = hotFile(new URL("../config/profiles.json",import.meta.url),raw=>
  z.record(profile).refine(entries=>entries.default && entries.coding).parse(JSON.parse(raw)));

