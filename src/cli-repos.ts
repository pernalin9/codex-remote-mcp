import * as fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {effectiveCatalog, isStructuredCatalog, parseCatalog, repoLabel} from "./projects.js";
import {acquireLocalLock} from "./local-lock.js";
const file=fileURLToPath(new URL("../config/repos.json",import.meta.url));
const [action,label,dir,option,note]=process.argv.slice(2);
const name=label?.trim();
type Entry=string|{path:string;note?:string;aliases?:string[]};
type Entries=Record<string,Entry>;
function load(): Entries | {mode:"all"|"allowlist";repos?:Entries} {
  return fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):{};
}
if(action==="list" || (action==="mode" && label===undefined)){
  const config=load();
  const parsed=parseCatalog(JSON.stringify(config));
  if(action==="mode")console.log(parsed.mode);
  else{
    try{process.loadEnvFile(new URL("../.env",import.meta.url));}
    catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
    const {mode,projects,manualCount,automaticCount,warning}=effectiveCatalog(parsed);
    console.log(JSON.stringify({config,effective:{mode,projects,manualCount,automaticCount,warning}},null,2));
  }
}else{
  if(!name || !["add","remove","mode"].includes(action) ||
    (action==="mode" && (dir || !["all","allowlist"].includes(name))) ||
    (action==="add" && (!dir || (option && (option!=="--note" || !note))))){
    throw Error("repo list | add <alias> <path> [--note text] | remove <alias> | mode [all|allowlist]");
  }
  const lock=file+".lock",tmp=file+"."+randomUUID()+".tmp";
  const release=acquireLocalLock(lock+".sqlite","Project catalog is locked");
  try{
    // Older CLI versions use an empty sentinel for a synchronous edit.
    if (fs.existsSync(lock) && Date.now()-fs.lstatSync(lock).mtimeMs>60_000) fs.unlinkSync(lock);
    const fd=fs.openSync(lock,"wx");
    try{
      const config=load();
      const parsed=parseCatalog(JSON.stringify(config));
      const structured=isStructuredCatalog(config);
      const entries=structured ? (config.repos as Entries|undefined) ?? {} : config as Entries;
      const match=parsed.byName.get(repoLabel(name));
      if(action==="add"){
        if(match||["__proto__","constructor","prototype"].includes(repoLabel(name)))throw Error("Alias already exists or is reserved");
        const root=fs.realpathSync.native(path.resolve(dir));
        if(!fs.statSync(root).isDirectory())throw Error("Expected a directory");
        entries[name]={path:root,note:note??""};
      }else if(action==="remove"){
        if(!match)throw Error("Unknown alias");
        delete entries[match.name];
      }
      const updated=structured || action==="mode"
        ? {...(structured ? config : {}),mode:action==="mode" ? name : parsed.mode,repos:entries}
        : entries;
      const content=JSON.stringify(updated,null,2)+"\n";
      parseCatalog(content);
      fs.writeFileSync(tmp,content,{flag:"wx"});
      fs.renameSync(tmp,file);
      if(action==="mode")console.log(name);
    }finally{
      fs.closeSync(fd);
      fs.unlinkSync(lock);
      if(fs.existsSync(tmp))fs.unlinkSync(tmp);
    }
  }finally{release();}
}

