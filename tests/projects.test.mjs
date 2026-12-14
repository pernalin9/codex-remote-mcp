import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";
import {diskPathKey, parseCatalog, wslPathVariants} from "../dist/projects.js";

function fixture(t) {
  const home=fs.mkdtempSync(fileURLToPath(new URL("./projects-fixture-",import.meta.url)));
  const config=path.join(home,"config");
  const dist=path.join(home,"dist");
  const codex=path.join(home,"codex");
  for(const dir of [config,dist,codex])fs.mkdirSync(dir);
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  for(const entry of fs.readdirSync(new URL("../dist",import.meta.url))){
    if(entry.endsWith(".js"))fs.copyFileSync(new URL("../dist/"+entry,import.meta.url),path.join(dist,entry));
  }
  fs.copyFileSync(new URL("../package.json",import.meta.url),path.join(home,"package.json"));
  fs.copyFileSync(new URL("../config/profiles.default.json",import.meta.url),path.join(config,"profiles.default.json"));
  fs.writeFileSync(path.join(config,"profiles.json"),JSON.stringify({default:{model:"test",reasoningEffort:"low"},coding:{model:"test",reasoningEffort:"low"}}));
  const repos=path.join(config,"repos.json");
  const write=value=>fs.writeFileSync(repos,JSON.stringify(value));
  const module=name=>import(pathToFileURL(path.join(dist,name+".js")).href);
  const env={...process.env,CODEX_HOME:codex,CODEX_EXE:path.join(home,"missing-codex"),PORT:"0",
    CODEX_BRIDGE_DATA_DIR:path.join(home,"data"),PUBLIC_BASE_URL:"https://bridge.example"};
  delete env.DEFAULT_REPO;
  delete env.ALLOW_FULL_ACCESS_REPOS;
  function cli(name,...args){
    const result=spawnSync(process.execPath,[path.join(dist,name+".js"),...args],{env,encoding:"utf8"});
    assert.ifError(result.error);
    return result;
  }
  for(const [key,value] of [["CODEX_HOME",codex],["DEFAULT_REPO",undefined],["ALLOW_FULL_ACCESS_REPOS",undefined]]){
    const prior=process.env[key];
    t.after(()=>{if(prior===undefined)delete process.env[key];else process.env[key]=prior;});
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
  return {home,config,codex,repos,write,module,cli};
}

function openState(file) {
  const db=new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER,created_at_ms INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
  `);
  return {
    db,
    add(id,name,position,created,roots){
      db.exec("BEGIN");
      db.prepare("INSERT INTO projects VALUES(?,?,?,?)").run(id,name,position,created);
      roots.forEach((root,i)=>db.prepare("INSERT INTO project_roots VALUES(?,?,?)").run(id,i,root));
      db.exec("COMMIT");
    }
  };
}

test("legacy reserved-looking project names and explicit allowlist remain valid",async t=>{
  const f=fixture(t);
  const old={mode:f.home,repos:{path:f.codex,aliases:["states"]}};
  assert.equal(parseCatalog(JSON.stringify(old)).mode,"allowlist");
  const {db,add}=openState(path.join(f.codex,"state_5.sqlite"));
  try{
    add("app","Discovered",0,0,[f.codex]);
    f.write({mode:"allowlist",repos:old});
    const {projectCatalog}=await f.module("projects");
    assert.deepEqual(projectCatalog().projects.map(({name})=>name),["mode","repos"]);
    assert.equal(projectCatalog().warning,undefined);
    assert.throws(()=>parseCatalog('{"mode":"invalid","repos":{}}'));
  }finally{db.close();}
});

test("all mode merges primary roots and tracks WAL changes without reopening the bridge",async t=>{
  const f=fixture(t);
  const dirs=["manual","same","collision","offline","secondary","new"].map(name=>path.join(f.home,name));
  const [manual,same,collision,offline,secondary,newRoot]=dirs;
  for(const dir of [manual,same,collision,secondary,newRoot])fs.mkdirSync(dir);
  const older=openState(path.join(f.codex,"state_9007199254740992.sqlite"));
  older.add("old","Wrong DB",0,0,[secondary]);
  older.db.close();
  const file=path.join(f.codex,"state_9007199254740993.sqlite");
  const {db,add}=openState(file);
  try{
    add("same","ENC 瓦片服务器",1,0,[same,secondary]);
    add("default-alias","通用",1,1,[same]);
    add("conflict","ENC",1,2,[collision]);
    add("dup","重复",2,1,[collision]);
    add("offline","残留",3,0,["relative/invalid",offline,secondary]);
    add("none","No roots",0,0,[]);
    f.write({mode:"all",repos:{Manual:manual,Tile:{path:same,aliases:["enc"],note:"manual note"},"ENC (collision)":f.codex}});
    const {projectCatalog,selectedProject,checkProjectDirectories,resolveProjectPath,fullAccessProjects}=await f.module("projects");
    const catalog=projectCatalog();
    assert.deepEqual(catalog.projects.map(({name})=>name),["Manual","Tile","ENC (collision)","ENC (2)","残留"]);
    assert.deepEqual(catalog.projects[1],{name:"Tile",path:same,aliases:["enc","ENC 瓦片服务器","通用"],note:"manual note"});
    assert.equal(catalog.byName.get("重复").path,collision);
    assert.equal(catalog.byName.get("残留").path,offline);
    assert.equal(selectedProject().name,"Manual");
    assert.equal(catalog.discoveredCount,5);
    assert.equal(catalog.automaticCount,2);
    assert.deepEqual(checkProjectDirectories(),{level:"WARN",unavailable:1,defaultAvailable:true});
    await assert.rejects(resolveProjectPath("残留"),/REPO_UNAVAILABLE/);
    assert.equal(fullAccessProjects().allowed.size,0);
    process.env.ALLOW_FULL_ACCESS_REPOS="enc，missing";
    assert.deepEqual([...fullAccessProjects().allowed.values()],["Tile"]);
    assert.deepEqual(fullAccessProjects().unknown,["missing"]);

    const main=fs.statSync(file,{bigint:true});
    const wal=fs.statSync(file+"-wal",{bigint:true});
    add("new","新增",2,0,[newRoot]);
    db.exec("BEGIN; DELETE FROM project_roots WHERE project_id='offline'; DELETE FROM projects WHERE id='offline'; COMMIT");
    assert.equal(fs.statSync(file,{bigint:true}).mtimeNs,main.mtimeNs);
    assert.ok(fs.statSync(file+"-wal",{bigint:true}).size>wal.size);
    const refreshed=projectCatalog();
    assert.deepEqual(refreshed.projects.map(({name})=>name),["Manual","Tile","ENC (collision)","ENC (2)","新增"]);
    assert.equal(checkProjectDirectories().level,"OK");
  }finally{db.close();}
});

test("missing, corrupt and incompatible SQLite degrade to manual entries",async t=>{
  const f=fixture(t);
  f.write({mode:"all",repos:{Manual:f.home}});
  const {projectCatalog}=await f.module("projects");
  const file=path.join(f.codex,"state_5.sqlite");
  for(const setup of [
    ()=>{},
    ()=>fs.writeFileSync(file,"not SQLite"),
    ()=>{fs.rmSync(file);const db=new DatabaseSync(file);db.exec("CREATE TABLE projects(id TEXT)");db.close();}
  ]){
    setup();
    const catalog=projectCatalog();
    assert.deepEqual(catalog.projects.map(({name})=>name),["Manual"]);
    assert.equal(catalog.warning,"CODEX_PROJECTS_UNAVAILABLE");
  }
  const {createStart}=await f.module("start");
  const result=await createStart(path.join(f.home,"missing"))({include_rules:false});
  assert.ok(result.warnings.includes("CODEX_PROJECTS_UNAVAILABLE"));
});

test("WSL alias keys, namespace paths and opt-in wake retries",async t=>{
  const f=fixture(t);
  const unc=String.raw`\\wsl$\Debian\home\example\project`;
  for(const spelling of [String.raw`\\?\UNC\wsl.localhost\Debian\home\example\project\.`,
    "//wsl.localhost/debian/home/example/project/",unc]){
    assert.equal(diskPathKey(spelling,"win32"),unc.toLowerCase());
  }
  assert.equal(diskPathKey(String.raw`\\?\D:\Folder\.`,"win32"),"d:\\folder");
  assert.deepEqual(wslPathVariants(unc),[unc,unc.replace("wsl$","wsl.localhost")]);
  const one="//wsl$/Test-Debian/home/example/project";
  const two="//wsl.localhost/test-debian/home/example/other";
  f.write({One:one,Two:two,Local:f.home});
  const {createProjectPathResolver,projectCatalog}=await f.module("projects");
  let woke=0;
  const attempts=new Map();
  const resolve=value=>{
    if(value===f.home)return value;
    attempts.set(value,(attempts.get(value)??0)+1);
    if(!woke || attempts.get(value)<3)throw Error("offline");
    return value;
  };
  const wake=async distro=>{assert.match(distro,/^test-debian$/i);woke++;};
  const resolveProject=createProjectPathResolver(wake,resolve,"win32",async ms=>assert.equal(ms,250));
  assert.equal(projectCatalog().projects.length,3);
  assert.equal(await resolveProject("Local"),f.home);
  assert.equal(woke,0);
  assert.deepEqual(await Promise.all([resolveProject("One"),resolveProject("Two")]),[one,two]);
  assert.equal(woke,1);
  assert.deepEqual([...attempts.values()],[3,3]);
  const failed=createProjectPathResolver(async()=>{throw Error("wsl unavailable");},
    ()=>{throw Error("offline");},"win32",async()=>{});
  await assert.rejects(failed("One"),/REPO_UNAVAILABLE/);
});

test("repo CLI preserves the configuration format and doctor reports effective mode and offline roots",t=>{
  const f=fixture(t);
  const cli=(...args)=>{
    const result=f.cli("cli-repos",...args);
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim();
  };
  assert.equal(cli("mode"),"allowlist");
  cli("add","Manual",f.home,"--note","keep this");
  const onDisk=()=>JSON.parse(fs.readFileSync(f.repos,"utf8"));
  const manual=onDisk();
  assert.equal(manual.Manual.note,"keep this");
  assert.equal(cli("mode","all"),"all");
  assert.deepEqual(onDisk(),{mode:"all",repos:manual});
  cli("add","Scratch",f.codex);
  cli("remove","scratch");
  assert.deepEqual(onDisk().repos,manual);
  const {db,add}=openState(path.join(f.codex,"state_5.sqlite"));
  try{
    fs.unlinkSync(path.join(f.home,"config","profiles.json"));
    const initial=f.cli("cli-doctor").stdout;
    assert.match(initial,/\[OK\] config\/profiles\.default\.json .*5 profiles/);
    assert.match(initial,/\[OK\] config\/repos\.json .*Mode: all\. Manual: 1\. Automatically discovered: 0/);
    add("off","Offline",0,0,[path.join(f.home,"offline")]);
    const diagnostic=f.cli("cli-doctor").stdout;
    assert.match(diagnostic,/\[WARN\] config\/repos\.json .*Mode: all\. Manual: 1\. Automatically discovered: 1 .*Unavailable directories: 1/);
    assert.equal(JSON.parse(cli("list")).effective.automaticCount,1);
    assert.equal(cli("mode","allowlist"),"allowlist");
    assert.deepEqual(onDisk(),{mode:"allowlist",repos:manual});
    assert.equal(JSON.parse(cli("list")).effective.automaticCount,0);
  }finally{db.close();}
  cli("mode","all");
  fs.rmSync(path.join(f.codex,"state_5.sqlite"));
  assert.match(f.cli("cli-doctor").stdout,/\[WARN\] config\/repos\.json .*CODEX_PROJECTS_UNAVAILABLE/);
});
