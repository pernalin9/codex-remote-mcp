import { execFile } from "node:child_process";
import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { hotFile } from "./config.js";

const repoConfig = z.object({
  path: z.string().min(1),
  aliases: z.array(z.string().min(1)).default([]),
  note: z.string().default("")
});
const entriesSchema = z.record(z.union([z.string().transform(path=>({path,aliases:[],note:""})),repoConfig]));
const modeSchema = z.enum(["all","allowlist"]);
const structuredSchema = z.object({mode:modeSchema,repos:entriesSchema.default({})});
type Project = z.output<typeof repoConfig> & {name:string};
export const repoLabel = (label:string) => label.trim().toLowerCase();

// A legacy catalog can have a project named "mode" or "repos".
export function isStructuredCatalog(raw:unknown):raw is {mode:unknown;repos?:unknown} {
  return raw!==null && typeof raw==="object" && "mode" in raw &&
    typeof raw.mode==="string" && !path.isAbsolute(raw.mode);
}
export function parseCatalog(raw:string) {
  const data:unknown = JSON.parse(raw);
  const {mode,repos} = isStructuredCatalog(data)
    ? structuredSchema.parse(data)
    : {mode:"allowlist" as const,repos:entriesSchema.parse(data)};
  const projects = Object.entries(repos).map(([name,p])=>({name,...p}));
  const byName = new Map<string,Project>();
  for (const project of projects) {
    for (const label of [project.name,...project.aliases]) {
      const key = repoLabel(label);
      if (!key || byName.has(key) || !path.isAbsolute(project.path)) throw new Error("Invalid project configuration");
      byName.set(key,project);
    }
  }
  return {mode,projects,byName};
}

function windowsPath(value:string) {
  return path.win32.normalize(value.replaceAll("/","\\").replace(/^\\\\\?\\UNC\\/i,"\\\\").replace(/^\\\\\?\\/,""));
}
export function canonicalDiskPath(real:string,platform=process.platform) {
  if(platform!=="win32")return real;
  const normalized=windowsPath(real).replace(/^\\\\wsl\.localhost\\/i,"\\\\wsl$\\");
  const root=path.win32.parse(normalized).root;
  return normalized.length>root.length ? normalized.replace(/\\+$/,"") : normalized;
}
export function diskPathKey(real:string,platform=process.platform) {
  return platform==="win32" ? canonicalDiskPath(real,platform).toLowerCase() : real;
}
export function directoryKey(directory:string) {
  try{return diskPathKey(realpathSync.native(directory));}
  catch{return diskPathKey(path.resolve(directory));}
}
const wslHost=/^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(?=\\|$)/i;
export function wslPathVariants(directory:string) {
  const normalized=windowsPath(directory);
  if(!wslHost.test(normalized))return [];
  return ["wsl$","wsl.localhost"].map(host=>normalized.replace(wslHost,(_,distro)=>"\\\\"+host+"\\"+distro));
}

const codexHome=()=>process.env.CODEX_HOME ?? path.join(os.homedir(),".codex");
export const PROJECTLESS_REPO="无项目";
type Discovered = Pick<Project,"name"|"path">;
let stateCache:{file:string;key:string;projects:Discovered[]}|undefined;
function stateFile(home:string) {
  let newest:{name:string;version:bigint}|undefined;
  for(const entry of readdirSync(home,{withFileTypes:true})){
    const match=/^state_(\d+)\.sqlite$/.exec(entry.name);
    if(!entry.isFile() || !match)continue;
    const version=BigInt(match[1]);
    if(!newest || version>newest.version)newest={name:entry.name,version};
  }
  if(!newest)throw Error("CODEX_PROJECTS_UNAVAILABLE");
  return path.join(home,newest.name);
}
function stateKey(file:string) {
  return ["","-wal","-shm"].map(suffix=>{
    try {
      const stat=statSync(file+suffix,{bigint:true});
      return [stat.ino,stat.mtimeNs,stat.ctimeNs,stat.size].join(":");
    } catch(error) {
      if(suffix && (error as NodeJS.ErrnoException).code==="ENOENT")return "-";
      throw error;
    }
  }).join("|");
}
function discoverProjects() {
  const file=stateFile(codexHome());
  const key=stateKey(file);
  if(stateCache?.file===file && stateCache.key===key)return stateCache.projects;
  const db=new DatabaseSync(file,{readOnly:true});
  const projects:Discovered[]=[];
  try{
    const rows=db.prepare(`
      SELECT p.id, p.name, r.path FROM projects p JOIN project_roots r ON r.project_id=p.id
      ORDER BY p.position ASC, p.created_at_ms ASC, p.id ASC, r.position ASC
    `).iterate();
    const seen=new Set<string>();
    for(const row of rows){
      if(typeof row.id!=="string" || typeof row.name!=="string" || !row.name.trim() ||
        typeof row.path!=="string" || row.path.includes("\0") || !path.isAbsolute(row.path) || seen.has(row.id))continue;
      seen.add(row.id);
      projects.push({name:row.name,path:row.path});
    }
  }finally{db.close();}
  // If a concurrent commit changed the files during the read, query again on the next call.
  if(stateKey(file)===key)stateCache={file,key,projects};
  return projects;
}
const loadCatalog = hotFile(new URL("../config/repos.json",import.meta.url),parseCatalog);
type CatalogConfig = ReturnType<typeof parseCatalog>;
export function effectiveCatalog(config:CatalogConfig) {
  const {mode}=config;
  const projects=config.projects.map(project=>({...project,aliases:[...project.aliases]}));
  const manualCount=projects.length;
  const manualDefault=config.byName.get(repoLabel("通用"))?.name ?? projects[0]?.name;
  const byName=new Map<string,Project>();
  const byPath=new Map<string,Project>();
  for(const project of projects){
    for(const label of [project.name,...project.aliases])byName.set(repoLabel(label),project);
    if(mode==="all"){
      const key=directoryKey(project.path);
      if(!byPath.has(key))byPath.set(key,project);
    }
  }
  let discoveredCount=0;
  let warning:"CODEX_PROJECTS_UNAVAILABLE"|undefined;
  if(mode==="all"){
    let discovered:Discovered[]=[];
    try{discovered=discoverProjects();}
    catch{stateCache=undefined;warning="CODEX_PROJECTS_UNAVAILABLE";}
    discoveredCount=discovered.length;
    for(const candidate of discovered){
      const key=directoryKey(candidate.path);
      const existing=byPath.get(key);
      if(existing){
        if(!byName.has(repoLabel(candidate.name))){
          existing.aliases.push(candidate.name);
          byName.set(repoLabel(candidate.name),existing);
        }
        continue;
      }
      let {name}=candidate;
      if(byName.has(repoLabel(name))){
        const base=path.basename(candidate.path);
        if(base)name=candidate.name+" ("+base+")";
        for(let i=2;byName.has(repoLabel(name));i++)name=candidate.name+" ("+i+")";
      }
      const project={...candidate,name,aliases:[],note:""};
      projects.push(project);
      byName.set(repoLabel(name),project);
      byPath.set(key,project);
    }
  }
  const defaultProject=manualDefault===undefined ? byName.get(repoLabel("通用")) ?? projects[0] : byName.get(repoLabel(manualDefault));
  return {mode,projects,byName,defaultProject,manualCount,discoveredCount,automaticCount:projects.length-manualCount,warning};
}
export function projectCatalog(){
  try{return effectiveCatalog(loadCatalog());}
  catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return effectiveCatalog(parseCatalog("{}"));throw e;}
}
export function selectedProject(name?:string,catalog=projectCatalog()) {
  const label=name ?? process.env.DEFAULT_REPO;
  return label===undefined ? catalog.defaultProject : catalog.byName.get(repoLabel(label));
}
export function checkProjectDirectories(catalog=projectCatalog()) {
  const available=catalog.projects.filter(({path})=>{
    try{
      if(!statSync(path).isDirectory())return false;
      accessSync(path,constants.R_OK|constants.X_OK);
      return true;
    }catch{return false;}
  });
  const defaultProject=selectedProject(undefined,catalog);
  const unavailable=catalog.projects.length-available.length;
  const defaultAvailable=defaultProject!==undefined && available.includes(defaultProject);
  const level:"OK"|"WARN"|"FAIL"=!defaultProject || !available.length || (catalog.mode==="allowlist" && unavailable)
    ? "FAIL" : unavailable || catalog.warning ? "WARN" : "OK";
  return {level,unavailable,defaultAvailable};
}

function reachableDirectory(directory:string) {
  const real=realpathSync.native(directory);
  if(!statSync(real).isDirectory())throw Error("REPO_UNAVAILABLE");
  return real;
}
export function fullAccessProjects() {
  const catalog=projectCatalog();
  const {byName}=catalog;
  const allowed=new Map<string,string>();
  const unknown:string[]=[];
  for(const label of (process.env.ALLOW_FULL_ACCESS_REPOS??"").split(/[,，]/).map(value=>value.trim()).filter(Boolean)){
    const project=byName.get(repoLabel(label));
    try{
      if(!project)throw Error("UNKNOWN_REPO");
      const root=reachableDirectory(project.path);
      if(isProjectlessDirectory(root,catalog))throw Error("FULL_ACCESS_NOT_ALLOWED");
      allowed.set(diskPathKey(root),project.name);
    }catch{unknown.push(label);}
  }
  return {allowed,unknown};
}

const runFile=promisify(execFile);
const wakeWsl=async (distro:string)=>{
  await runFile(path.join(process.env.SystemRoot || "C:\\Windows","System32","wsl.exe"),
    ["-d",distro,"--","true"],{timeout:10_000,windowsHide:true});
};
export function createProjectPathResolver(wake=wakeWsl,resolve=reachableDirectory,platform=process.platform,wait=delay) {
  const waking=new Map<string,Promise<void>>();
  return async (name?:string) => {
    const project=selectedProject(name);
    if(!project)throw Error(name && isProjectlessRepo(name) ? "PROJECTLESS_NOT_BROWSABLE" : "UNKNOWN_REPO");
    try{return resolve(project.path);}catch{}
    const distro=platform==="win32" ? wslHost.exec(windowsPath(project.path))?.[1] : undefined;
    if(distro && !/^-|[\x00-\x1f]/.test(distro)){
      const key=distro.toLowerCase();
      let pending=waking.get(key);
      if(!pending){
        pending=Promise.resolve().then(()=>wake(distro)).finally(()=>waking.delete(key));
        waking.set(key,pending);
      }
      try{await pending;}catch{}
      for(let i=0;i<3;i++){
        await wait(250);
        try{return resolve(project.path);}catch{}
      }
    }
    throw Error("REPO_UNAVAILABLE");
  };
}
export const resolveProjectPath=createProjectPathResolver();

// Read only the desktop path setting. Ignore all other TOML values.
function desktopWorkspace(raw:string) {
  let desktop=false,multiline:string|undefined;
  let workspace:string|undefined;
  for(const line of raw.replace(/^\uFEFF/,"").split(/\r?\n/)){
    if(multiline){
      if(line.includes(multiline))multiline=undefined;
      continue;
    }
    if(/^\s*\[/.test(line)){
      desktop=/^\s*\[\s*(?:desktop|"desktop"|'desktop')\s*\]\s*(?:#.*)?$/.test(line);
      continue;
    }
    const block=/=\s*("""|''')(.*)$/.exec(line);
    if(block){
      if(!block[2].includes(block[1]))multiline=block[1];
      continue;
    }
    if(!desktop)continue;
    const setting=/^\s*(?:"?(projectlessWorkspaceRoot|projectless_workspace_root)"?|'(projectlessWorkspaceRoot|projectless_workspace_root)')\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if(!setting)continue;
    const value=setting[3];
    if(value.startsWith("'"))workspace=value.slice(1,-1);
    else try{workspace=JSON.parse(value);}catch{}
  }
  return workspace;
}

let desktopConfig:{file:string;read:()=>string|undefined}|undefined;
export function projectlessWorkspaceRoot() {
  const file=path.resolve(codexHome(),"config.toml");
  if(desktopConfig?.file!==file)desktopConfig={file,read:hotFile(pathToFileURL(file),desktopWorkspace,1024*1024)};
  let configured:string|undefined;
  try{configured=desktopConfig.read();}catch{}
  if(configured && /^~[\\/]/.test(configured))configured=path.join(os.homedir(),configured.slice(2));
  const root=configured && path.isAbsolute(configured) && !configured.includes("\0")
    ? configured : path.join(os.homedir(),"Documents","Codex");
  try{return reachableDirectory(root);}catch{return undefined;}
}

export function isProjectlessRepo(label:string,catalog=projectCatalog()) {
  const key=repoLabel(label);
  return catalog.mode==="all" && (key===PROJECTLESS_REPO || key==="projectless") &&
    !catalog.byName.has(PROJECTLESS_REPO) && !catalog.byName.has(key);
}
export function projectlessThreadDirectory(cwd:string,catalog=projectCatalog(),root=catalog.mode==="all" ? projectlessWorkspaceRoot() : undefined) {
  if(catalog.mode!=="all" || !root || !path.isAbsolute(cwd))return;
  try{
    const real=reachableDirectory(cwd);
    const rel=path.relative(canonicalDiskPath(root),canonicalDiskPath(real));
    if(rel!=="" && rel!==".." && !rel.startsWith(".."+path.sep) && !path.isAbsolute(rel))return real;
  }catch{}
}
export function isProjectlessDirectory(cwd:string,catalog=projectCatalog(),root?:string) {
  return projectlessThreadDirectory(cwd,catalog,root)!==undefined;
}

export function exposedDirectory(cwd:string,selected?:string) {
  const actual=directoryKey(cwd);
  if(selected!==undefined)return directoryKey(selected)===actual;
  const catalog=projectCatalog();
  return catalog.projects.some(root=>directoryKey(root.path)===actual) || isProjectlessDirectory(cwd,catalog);
}
