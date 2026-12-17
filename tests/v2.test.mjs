import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import nativeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {LOCAL_VERSION,LOCAL_SCHEMA_VERSION} from "../dist/version.js";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { attachments, listFiles, readFile, resolveLocalImages, writeFile } from "../dist/file-ops.js";
import { reply } from "../dist/tool-response.js";
import { createLogPrefixer } from "../dist/log-lines.js";

const png = Buffer.from("89504e470d0a1a0a","hex");
const threadId = randomUUID();
const sharedDist = fileURLToPath(new URL("../dist/",import.meta.url));
const testsDir = fileURLToPath(new URL("./",import.meta.url));

function fixture(t) {
  const home = fs.mkdtempSync(path.join(testsDir,"v2-"));
  const cleanups = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally { fs.rmSync(home,{recursive:true,force:true}); }
  });
  return {home,cleanups};
}

function runtimeFixture(t) {
  const f = fixture(t);
  const tempData=path.join(f.home,"data");
  const previousData=process.env.CODEX_BRIDGE_DATA_DIR;
  process.env.CODEX_BRIDGE_DATA_DIR=tempData;
  t.after(()=>{
    if(previousData===undefined)delete process.env.CODEX_BRIDGE_DATA_DIR;
    else process.env.CODEX_BRIDGE_DATA_DIR=previousData;
  });
  const dist = path.join(f.home,"dist");
  const config = path.join(f.home,"config");
  const fallback = path.join(f.home,"Fallback");
  const target = path.join(f.home,"Target");
  for (const directory of [dist,config,fallback,target]) fs.mkdirSync(directory);
  for (const file of fs.readdirSync(sharedDist).filter(name => name.endsWith(".js"))) {
    fs.copyFileSync(path.join(sharedDist,file),path.join(dist,file));
  }
  const repos = path.join(config,"repos.json");
  fs.writeFileSync(repos,JSON.stringify({Fallback:fallback,Target:{path:target,aliases:["alias"]}}));
  fs.copyFileSync(new URL("../package.json",import.meta.url),path.join(f.home,"package.json"));
  fs.copyFileSync(new URL("../config/profiles.default.json",import.meta.url),path.join(config,"profiles.default.json"));
  fs.writeFileSync(path.join(config,"profiles.json"),JSON.stringify({
    default:{model:"fixture",reasoningEffort:"low"},coding:{model:"fixture",reasoningEffort:"low"}
  }));
  fs.writeFileSync(path.join(f.home,"rpc.json"),JSON.stringify({target,threadId}));
  const fake = 'import fs from "node:fs"; import path from "node:path"; import {createInterface} from "node:readline"; ('+
    fakeAppServer.toString()+')();';
  for (const root of [fallback,target]) fs.writeFileSync(path.join(root,"app-server"),fake);
  const module = name => import(pathToFileURL(path.join(dist,name+".js")).href);
  return {...f,dist,repos,fallback,target,tempData,module,log:path.join(f.home,"requests.jsonl")};
}

function fakeAppServer() {
  const cwd = process.cwd();
  let home=path.dirname(cwd);
  while(!fs.existsSync(path.join(home,"rpc.json")) && path.dirname(home)!==home)home=path.dirname(home);
  const {target,threadId,listPages,threadRoots} = JSON.parse(fs.readFileSync(path.join(home,"rpc.json"),"utf8"));
  const user = (text,id) => ({type:"userMessage",id,content:[{type:"text",text}]});
  const agent = (text,id,phase) => ({type:"agentMessage",id,text,phase});
  const history = [
    {id:"old",status:"completed",items:[user("first","u1"),agent("old response","a1","final_answer")]},
    {id:"new",status:"completed",items:[user("🌱".repeat(180),"u2"),agent("progress","a2","commentary"),
      agent("A".repeat(8000)+"\n\n"+"🌱".repeat(3400),"a3","final_answer")]}
  ];
  const report = message => console.log(JSON.stringify(message));
  const notices = createInterface({input:process.stdin});
  notices.on("line",line => {
    const req = JSON.parse(line);
    if(req.id===undefined)return;
    fs.appendFileSync(path.join(home,"requests.jsonl"),JSON.stringify({cwd,temp:[process.env.TEMP,process.env.TMP,process.env.TMPDIR],...req})+"\n");
    const reply = result => report({id:req.id,result});
    switch(req.method) {
      case "thread/list": {
        const i=Number(req.params.cursor??0);
        const data=listPages?.[i]??[];
        const dirs=req.params.cwd;
        const filtered=dirs ? data.filter(t=>dirs.includes(t.cwd)) : data;
        reply({data:filtered,nextCursor:listPages?.[i+1] ? String(i+1) : null});
        break;
      }
      case "thread/read":
        reply({thread:{cwd:threadRoots?.[req.params.threadId]??target,id:req.params.threadId,name:"fixture",turns:req.params.includeTurns ? history : []}});
        break;
      case "thread/turns/list":
        if(req.params.sortDirection==="asc"){
          reply(req.params.cursor ? {data:[history[1]],nextCursor:null} : {data:[history[0]],nextCursor:"newer"});
          break;
        }
        reply(req.params.cursor ? {data:[history[0]],nextCursor:null}
          : {data:[history[1]],nextCursor:"older"});
        break;
      case "thread/fork":
        reply({thread:{id:threadId,cwd:req.params.cwd??target,name:null},sandbox:{type:{
          "read-only":"readOnly","workspace-write":"workspaceWrite","danger-full-access":"dangerFullAccess"
        }[req.params.sandbox]}});
        break;
      case "thread/resume":
      case "thread/start":
        reply({thread:{id:threadId,cwd:req.params.cwd??target,status:{type:"idle"},name:"fixture"},cwd:req.params.cwd??target,model:"fixture",
          sandbox:{type:fs.existsSync(path.join(home,"wrong-sandbox"))?"dangerFullAccess":{
            "read-only":"readOnly","workspace-write":"workspaceWrite","danger-full-access":"dangerFullAccess"
          }[req.params.sandbox]}});
        break;
      case "turn/start": {
        const turnId = "active", item = agent("界".repeat(240),"note","commentary");
        const status = (method,item,turn=turnId,thread=threadId) => report({method,params:{threadId:thread,turnId:turn,item}});
        status("item/started",item);
        status("item/started",{type:"reasoning",id:"pending",content:["private reasoning"]});
        status("item/completed",item,"wrong-turn");
        status("item/completed",item,turnId,"wrong-thread");
        status("item/completed",item);
        status("item/completed",item);
        reply({turn:{id:turnId}});
        const finish = () => {
          if(prompt.startsWith("test approvals")){
            status("item/completed",agent("first","part","partial_answer"));
            status("item/completed",{type:"commandExecution",id:"tool"});
          }
          status("item/completed",agent("final text","final","final_answer"));
          report({method:"turn/completed",params:{threadId,turn:{id:turnId,status:"completed"}}});
        };
        const prompt=req.params.input[0].text;
        const guardian=/^guardian (denied|timedOut)\b/.exec(prompt)?.[1];
        if(guardian){
          const approval=(event,state,turn=turnId,thread=threadId)=>report({
            method:"item/autoApprovalReview/"+event,
            params:{threadId:thread,turnId:turn,review:{status:state,rationale:"private reviewer rationale"}}
          });
          approval("started","inProgress");
          const timer=setInterval(()=>{
            if(!fs.existsSync(path.join(home,"decision-"+guardian)))return;
            clearInterval(timer);
            approval("completed",guardian);
            const foreign=guardian==="denied"?"timedOut":"denied";
            approval("completed",foreign,"wrong-turn");
            approval("completed",foreign,turnId,"wrong-thread");
            const finishTimer=setInterval(()=>{
              if(fs.existsSync(path.join(home,"finish-"+guardian))){clearInterval(finishTimer);finish();}
            },15);
            finishTimer.unref();
          },15);
          timer.unref();
        }else if(prompt.startsWith("hold progress")){
          const timer=setInterval(()=>{
            if(fs.existsSync(path.join(home,"finish"))){clearInterval(timer);finish();}
          },15);
          timer.unref();
        }else finish();
        break;
      }
      default: reply({});
    }
  });
}

async function eventually(check) {
  const deadline=Date.now()+5000;
  do {
    const value=await check();
    if(value)return value;
    await delay(20);
  } while(Date.now()<deadline);
  assert.fail("Timed out waiting for fixture state");
}

test("workflow rules merge optional user rules and hot reload file changes",async t=>{
  const f=runtimeFixture(t);
  const systemFile=path.join(f.home,"config","gemini-instructions.md");
  const userFile=path.join(f.home,"config","user-instructions.md");
  const {rules,readWorkflowRules}=await f.module("config");
  const system="System rules.\r\n";
  const heading="# 以下为用户自定义规则";

  assert.throws(rules,{code:"ENOENT"});
  fs.writeFileSync(systemFile," \n");
  assert.throws(rules,/EMPTY_WORKFLOW_RULES/);
  fs.writeFileSync(systemFile,system);
  assert.deepEqual(readWorkflowRules(),{text:system,userLoaded:false});

  fs.writeFileSync(userFile," \r\n\t");
  assert.deepEqual(readWorkflowRules(),{text:system,userLoaded:false});

  const titledUser=" \n"+heading+"\nKeep exact wording.\n";
  fs.writeFileSync(userFile,titledUser);
  assert.deepEqual(readWorkflowRules(),{text:system+"\n\n"+titledUser,userLoaded:true});

  const untitledPrefix=system+"\n\n"+heading+"\n\n";
  fs.writeFileSync(userFile,"First");
  assert.equal(rules(),untitledPrefix+"First");
  fs.writeFileSync(userFile,"Other");
  assert.equal(rules(),untitledPrefix+"Other");

  const userAtLimit="😀".repeat(10000-[...untitledPrefix].length);
  fs.writeFileSync(userFile,userAtLimit);
  assert.equal([...rules()].length,10000);
  fs.writeFileSync(userFile,userAtLimit+"!");
  assert.throws(rules,/WORKFLOW_RULES_OVER_10000/);

  fs.unlinkSync(userFile);
  assert.deepEqual(readWorkflowRules(),{text:system,userLoaded:false});
  fs.writeFileSync(userFile,"Restored");
  assert.equal(rules(),untitledPrefix+"Restored");
});

test("text reads preserve byte metadata for UTF-16 and regular-file hard links",t => {
  const root=fs.realpathSync.native(fixture(t).home);
  const put=(name,body)=>fs.writeFileSync(path.join(root,name),body);
  const body=Buffer.from("one\r\n二\r\n","utf16le");
  for(const [name,bytes] of [
    ["le.txt",Buffer.concat([Buffer.from("fffe","hex"),body])],
    ["be.txt",Buffer.concat([Buffer.from("feff","hex"),Buffer.from(body).swap16()])]
  ]){
    put(name,bytes);
    const result=readFile(root,{relative_path:name});
    assert.equal(result.content,"L1: one\nL2: 二");
    assert.equal(result.size_bytes,bytes.length);
    assert.equal(result.sha256,createHash("sha256").update(bytes).digest("hex"));
  }
  put("odd.txt",Buffer.from("fffe61","hex"));
  put("report","%PDF-1.7");
  put("looks-like-text.PDF","plain text");
  for(const file of ["odd.txt","report","looks-like-text.PDF"]) {
    assert.throws(()=>readFile(root,{relative_path:file}),{message:"binary_file"});
  }
  put("hard.txt","linked text");
  fs.linkSync(path.join(root,"hard.txt"),path.join(root,"alias.txt"));
  const alias=readFile(root,{relative_path:"alias.txt"});
  assert.equal(alias.content,"L1: linked text");
  assert.equal(alias.sha256,readFile(root,{relative_path:"hard.txt"}).sha256);
  if(process.platform!=="win32"){
    execFileSync("mkfifo",[path.join(root,"pipe")]);
    assert.throws(()=>readFile(root,{relative_path:"pipe"}),{message:"not_regular_file"});
    assert.ok(listFiles(root,{}).entries.every(entry=>entry.path!=="pipe"));
  }
  put("Case.txt","a");put("case.txt","b");
  const expanded=attachments(root,"[[ATTACH_FILE: Case.txt]]\n[[ATTACH_FILE: case.txt]]");
  assert.equal(expanded.length,process.platform==="win32"?1:2);
});

test("directory listing skips sensitive names, links and special files with bounded scan and response",t => {
  const {home}=fixture(t);
  const root=path.join(fs.realpathSync.native(home),"repo");
  fs.mkdirSync(root);
  for(const dir of ["src","src/deep","Samples~",".git","node_modules",".codex"])fs.mkdirSync(path.join(root,dir));
  for(const file of ["src/a.TS","src/deep/b.ts","Samples~/readme~.txt",".git/config","node_modules/hidden",".codex/auth.json",".Env","private.p12","hard"]){
    fs.writeFileSync(path.join(root,file),"abc");
  }
  fs.linkSync(path.join(root,"hard"),path.join(root,"also-hard"));
  fs.symlinkSync(home,path.join(root,"outside"),"junction");
  fs.symlinkSync(path.join(root,"src"),path.join(root,"inside"),"junction");
  fs.symlinkSync(path.join(root,".codex"),path.join(root,"sensitive-alias~"),"junction");
  const full=listFiles(root,{});
  assert.deepEqual(full.entries.map(e=>e.path).sort(),
    [".codex","Samples~","Samples~/readme~.txt","also-hard","hard","src","src/a.TS","src/deep","src/deep/b.ts"]);
  const depths=full.entries.map(e=>e.path.split("/").length);
  assert.deepEqual(depths,[1,1,1,1,1,2,2,2,3]);
  assert.deepEqual(listFiles(root,{limit:5}),{entries:full.entries.slice(0,5),truncated:true});
  assert.deepEqual(listFiles(root,{max_depth:1}),{entries:full.entries.slice(0,5),truncated:false});
  assert.equal(listFiles(root,{filter:".ts",limit:1}).entries[0].path,"src/a.TS");
  assert.equal(readFile(root,{relative_path:"Samples~/readme~.txt"}).content,"L1: abc");
  assert.throws(()=>readFile(root,{relative_path:"sensitive-alias~/auth.json"}),{message:"blocked_sensitive_path"});
  if(process.platform==="win32" && fs.existsSync(path.join(root,"CODEX~1","auth.json"))){
    assert.throws(()=>readFile(root,{relative_path:"CODEX~1/auth.json"}),{message:"blocked_sensitive_path"});
  }
  for(const relative_path of ["Samples~/COM1.txt","Samples~/bad?.txt"]){
    assert.throws(()=>readFile(root,{relative_path}),{message:"invalid_path"});
  }
  assert.deepEqual(listFiles(root,{subdir:"src",max_depth:1,filter:".ts"}).entries,
    [{path:"src/a.TS",type:"file",size_bytes:3}]);
  for(const subdir of [".git","node_modules","..","outside","inside"])assert.throws(()=>listFiles(root,{subdir}));
  assert.equal(listFiles(root,{limit:1}).truncated,true);

  const long="界".repeat(60);
  fs.mkdirSync(path.join(root,long));
  for(let n=0;n<300;n++)fs.writeFileSync(path.join(root,long,"档".repeat(90)+n),"");
  const sized=listFiles(root,{subdir:long,limit:300});
  assert.equal(sized.truncated,true);
  assert.ok(sized.entries.length<300);
  assert.ok(Buffer.byteLength(JSON.stringify({content:[{type:"text",text:JSON.stringify(sized)}]}))<126*1024);

  const many=path.join(root,"many");
  fs.mkdirSync(many);
  for(let n=0;n<5001;n++)fs.writeFileSync(path.join(many,".env."+n),"");
  assert.deepEqual(listFiles(root,{subdir:"many",filter:"absent"}),{entries:[],truncated:true});
});

test("local images require supported signatures, regular files and contained relative paths",t => {
  const {home}=fixture(t);
  const root=path.join(fs.realpathSync.native(home),"repo");
  fs.mkdirSync(root);
  const valid={
    "a.PNG":png,"b.jpg":Buffer.from("ffd8ff","hex"),"c.gif":Buffer.from("GIF89a"),
    "d.webp":Buffer.from("RIFF0000WEBP")
  };
  for(const [name,body] of Object.entries(valid))fs.writeFileSync(path.join(root,name),body);
  assert.equal(resolveLocalImages(root,Object.keys(valid)).length,4);
  assert.throws(()=>resolveLocalImages(root,[...Object.keys(valid),"a.PNG"]),{message:"too_many_images"});
  fs.writeFileSync(path.join(home,"outside.png"),png);
  fs.symlinkSync(home,path.join(root,"external"),"junction");
  fs.mkdirSync(path.join(root,".git"));
  fs.writeFileSync(path.join(root,".git","sensitive.png"),png);
  fs.writeFileSync(path.join(root,"bad.jpg"),png);
  fs.writeFileSync(path.join(root,"large.png"),png);
  fs.truncateSync(path.join(root,"large.png"),10*1024*1024+1);
  fs.linkSync(path.join(root,"a.PNG"),path.join(root,"link.png"));
  assert.equal(resolveLocalImages(root,["link.png"])[0].size,png.length);
  for(const [name,message] of [
    ["../outside.png","invalid_path"],[path.join(root,"b.jpg"),"invalid_path"],
    ["external/outside.png","invalid_path"],[".git/sensitive.png","blocked_sensitive_path"],
    ["large.png","file_too_large"],["bad.jpg","invalid_image"]
  ])assert.throws(()=>resolveLocalImages(root,[name]),{message});
});

test("read pages distinguish range boundaries, content truncation and search hit limits",t=>{
  const root=fs.realpathSync.native(fixture(t).home);
  const relative_path="lines.txt";
  fs.writeFileSync(path.join(root,relative_path),["alpha","beta","gamma","delta"].join("\n"));
  const read=options=>readFile(root,{relative_path,with_line_numbers:false,...options});
  const page=({content,returned_range,truncated,has_more,next_start_line})=>
    ({content,returned_range,truncated,has_more,next_start_line});
  assert.deepEqual(page(read({end_line:2})),{
    content:"alpha\nbeta",returned_range:[1,2],truncated:false,has_more:true,next_start_line:3
  });
  assert.deepEqual(page(read({max_chars:8})),{
    content:"alpha",returned_range:[1,1],truncated:true,has_more:true,next_start_line:2
  });
  assert.deepEqual(page(read({start_line:2,max_chars:3})),{
    content:"bet",returned_range:[2,2],truncated:true,has_more:true,next_start_line:3
  });
  assert.deepEqual(page(read({start_line:3})),{
    content:"gamma\ndelta",returned_range:[3,4],truncated:false,has_more:false,next_start_line:null
  });
  assert.deepEqual(page(read({start_line:5})),{
    content:"",returned_range:null,truncated:false,has_more:false,next_start_line:null
  });
  const search=query=>({search_query:query,context_lines:0});
  assert.deepEqual(page(read(search("beta"))),{
    content:"beta",returned_range:[2,2],truncated:false,has_more:false,next_start_line:null
  });
  assert.deepEqual(page(read(search("missing"))),{
    content:"",returned_range:null,truncated:false,has_more:false,next_start_line:null
  });
  assert.deepEqual(page(read({start_line:1,end_line:2,search_query:"delta",context_lines:0})),{
    content:"",returned_range:null,truncated:false,has_more:false,next_start_line:null
  });
  assert.deepEqual(page(read({start_line:1,end_line:2,search_query:"beta",context_lines:5})),{
    content:"alpha\nbeta",returned_range:[1,2],truncated:false,has_more:false,next_start_line:null
  });
  fs.writeFileSync(path.join(root,relative_path),Array(11).fill("hit").join("\n")+"\ncontext");
  const first=read({search_query:"hit",context_lines:1});
  assert.equal(first.match_count,10);
  assert.deepEqual(first.returned_range,[1,11]);
  assert.equal(first.truncated,true);
  assert.equal(first.has_more,true);
  assert.equal(first.next_start_line,11);
  const second=read({...search("hit"),start_line:first.next_start_line});
  assert.equal(second.match_count,1);
  assert.deepEqual(page(second),{
    content:"hit",returned_range:[11,11],truncated:false,has_more:false,next_start_line:null
  });
  const clipped=read({...search("hit"),max_chars:5});
  assert.equal(clipped.next_start_line,2);
  assert.equal(clipped.has_more,true);
  fs.writeFileSync(path.join(root,relative_path),Array(300).fill("line").concat("last").join("\n"));
  const normal=read({});
  assert.deepEqual(normal.returned_range,[1,300]);
  assert.equal(normal.truncated,false);
  assert.equal(normal.next_start_line,301);
  assert.equal(attachments(root,"[[ATTACH_FILE: lines.txt:1-2]]")[0].content,"L1: line\nL2: line");
  fs.writeFileSync(path.join(root,relative_path),"a".repeat(17990)+"\nlonger second line");
  assert.deepEqual(attachments(root,"[[ATTACH_FILE: lines.txt:1-2]]"),[{path:relative_path,skipped_reason:"budget_exceeded"}]);
});

test("response fallback preserves file pagination and remains bounded",()=>{
  const pagination={next_start_line:14,returned_range:[10,13],has_more:true};
  const response=reply({...pagination,content:"\t".repeat(40000),final_response:"\u0001".repeat(40000),
    shared_preview:{large:"x".repeat(126*1024)}});
  assert.ok(Buffer.byteLength(JSON.stringify(response))<=126*1024);
  assert.deepEqual(JSON.parse(response.content[0].text),{...pagination,truncated:true,error:"response_budget_exceeded"});
});

test("exclusive handoff publication links the open draft and cleans up after a competing create",t=>{
  const root=fs.realpathSync.native(fixture(t).home);
  const dir=path.join(root,".ai-handoff");
  const {writeFileSync,linkSync,unlinkSync}=fs;
  let draftFd,publishedTemp,links=0;
  t.mock.method(nativeFs,"writeFileSync",(file,...args)=>{
    if(typeof file==="number")draftFd=file;
    return writeFileSync(file,...args);
  });
  t.mock.method(nativeFs,"linkSync",(tmp,dest)=>{
    assert.equal(fs.readFileSync(tmp,"utf8"),"draft");
    if(++links===2)writeFileSync(dest,"other",{flag:"wx"});
    linkSync(tmp,dest);
    publishedTemp=tmp;
  });
  t.mock.method(nativeFs,"unlinkSync",tmp=>{
    // The writer must stay open through removal of the published temp name.
    if(tmp===publishedTemp){
      assert.equal(fs.fstatSync(draftFd,{bigint:true}).ino,fs.statSync(tmp,{bigint:true}).ino);
      publishedTemp=undefined;
    }
    unlinkSync(tmp);
  });
  try{
    syncBuiltinESMExports();
    const create=name=>writeFile(root,name,{content:"draft",overwrite:false});
    const saved=create("draft.md");
    assert.equal(publishedTemp,undefined);
    assert.throws(()=>fs.fstatSync(draftFd),{code:"EBADF"});
    assert.equal(writeFile(root,"draft.md",{content:"updated",expected_sha256:saved.sha256}).size_bytes,7);
    assert.throws(()=>create("race.md"),{code:"EEXIST"});
    assert.throws(()=>fs.fstatSync(draftFd),{code:"EBADF"});
    assert.equal(links,2);
    assert.equal(fs.readFileSync(path.join(dir,"race.md"),"utf8"),"other");
    assert.deepEqual(fs.readdirSync(dir).sort(),["draft.md","race.md"]);
  }finally{
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("handoff writes validate paths, versions and all edits before replacing a file",t=>{
  const root=fs.realpathSync.native(fixture(t).home);
  const filename="Documentation~/draft~.txt", written_path=".ai-handoff/"+filename;
  const source="\uFEFF头\r\nalpha\r\nrepeat repeat\r\naaaa";
  const digest=text=>createHash("sha256").update(text).digest("hex");
  const file=path.join(root,written_path);
  const edit=(old_text,new_text)=>({old_text,new_text});
  for(const name of [".ENV","nested/.env.local","secret.key","myPassword.txt","nested/.codex/Auth.json","nested/.git/file"]){
    assert.throws(()=>writeFile(root,name,{content:"test"}),{message:"blocked_sensitive_path"});
  }
  assert.throws(()=>writeFile(root,filename,{content:"x",expected_sha256:digest("")}),{message:"not_found"});
  assert.throws(()=>writeFile(root,filename,{edits:[edit("x","y")]}),{message:"not_found"});
  assert.equal(fs.existsSync(path.join(root,".ai-handoff")),false);
  assert.deepEqual(writeFile(root,filename,{content:source,overwrite:false}),{
    written_path,size_bytes:Buffer.byteLength(source),sha256:digest(source)
  });
  for(const [input,message] of [
    [{content:"x",overwrite:false},"already_exists"],
    [{content:"x",expected_sha256:"bad"},"invalid_sha256"],
    [{content:"x",expected_sha256:digest("old version")},"sha256_mismatch"],
    [{edits:[edit("alpha","updated")],expected_sha256:digest("old version")},"sha256_mismatch"],
    [{edits:[edit("alpha","updated"),edit("absent","x")]},"patch_not_found"],
    [{edits:[edit("repeat","x")]},"patch_ambiguous"],
    [{edits:[edit("aaa","x")]},"patch_ambiguous"],
    [{edits:[edit("alpha","界".repeat(350000))]},"file_too_large"],
    [{content:"x",edits:[edit("alpha","updated")]},"invalid_write_input"],
    [{edits:[edit("alpha","updated")],overwrite:false},"invalid_write_input"],
    [{edits:[edit("","updated")]},"invalid_write_input"],
    [{edits:[]},"invalid_write_input"],
    [{},"invalid_write_input"]
  ]){
    assert.throws(()=>writeFile(root,filename,input),{message});
    assert.equal(fs.readFileSync(file,"utf8"),source);
  }
  const updated=source.replace("alpha",()=>"$& exact");
  assert.deepEqual(writeFile(root,filename,{
    edits:[edit("alpha","intermediate"),edit("intermediate","$& exact")],expected_sha256:digest(source).toUpperCase()
  }),{written_path,size_bytes:Buffer.byteLength(updated),sha256:digest(updated)});
  assert.equal(fs.readFileSync(file,"utf8"),updated);
  const originalLink=path.join(root,"linked.txt");
  fs.linkSync(file,originalLink);
  assert.equal(writeFile(root,filename,{content:"new",expected_sha256:digest(updated)}).sha256,digest("new"));
  assert.equal(fs.readFileSync(file,"utf8"),"new");
  assert.equal(fs.readFileSync(originalLink,"utf8"),updated);
  fs.writeFileSync(file,Buffer.from([0xff]));
  assert.throws(()=>writeFile(root,filename,{edits:[edit("x","y")]}),{message:"invalid_utf8"});
  assert.deepEqual(fs.readdirSync(path.dirname(file)),["draft~.txt"]);
});

test("images resolve in the resumed root, participate in both dedupe checks, and keep progress separate",async t => {
  const f=runtimeFixture(t);
  const [{createReviewer},{Jobs},{resetCodexServers}]=await Promise.all([
    f.module("app-server-client"),f.module("jobs"),f.module("stdio")
  ]);
  const db=new DatabaseSync(path.join(f.home,"test.sqlite"));
  const jobs=new Jobs(db,createReviewer(process.execPath));
  f.cleanups.push(async()=>{await jobs.shutdown();await resetCodexServers();db.close();});
  const file=path.join(f.target,"image.png");
  fs.writeFileSync(file,png);
  fs.writeFileSync(path.join(f.target,"other.png"),png);
  fs.writeFileSync(path.join(f.fallback,"image.png"),"invalid");
  const args={thread_id:threadId,prompt:"hold progress",local_images:["image.png"],wait_seconds:0};
  await assert.rejects(jobs.submit("review",{...args,repo:"Fallback"}),/THREAD_PROJECT_MISMATCH/);
  const first=await jobs.submit("execute",{...args,idempotency_key:"same"});
  const running=await eventually(async()=>{
    const result=await jobs.get(first.job_id);
    assert.equal(result.status,"running",JSON.stringify(result));
    return result.latest_note && result;
  });
  assert.equal(running.steps_completed,1);
  assert.equal(running.latest_note,"界".repeat(200));
  assert.equal(running.final_response,undefined);
  assert.equal("repo" in running,false);
  assert.equal((await jobs.submit("execute",{...args,idempotency_key:"same"})).job_id,first.job_id);
  fs.writeFileSync(path.join(f.home,"finish"),"");
  const done=await jobs.get(first.job_id,5);
  assert.equal(done.final_response,"final text");
  assert.equal(done.status,"completed");
  const sent=fs.readFileSync(f.log,"utf8").trim().split("\n").map(line=>JSON.parse(line))
    .find(req=>req.method==="turn/start");
  assert.deepEqual(sent.params.input[1],{type:"localImage",path:fs.realpathSync.native(file)});
  assert.match(sent.params.input[0].text,/\[\[ATTACH_FILE: relative\/path:start-end\]\]/);
  assert.doesNotMatch(sent.params.input[0].text,/VERDICT:|COPY_PENDING|正式用户文案/);
  assert.equal((await jobs.submit("execute",{...args,wait_seconds:5})).job_id,first.job_id);
  const changed=await jobs.submit("execute",{...args,local_images:["other.png"],wait_seconds:5});
  assert.notEqual(changed.job_id,first.job_id);
  await assert.rejects(jobs.submit("execute",{...args,local_images:["other.png"],idempotency_key:"same"}),/IDEMPOTENCY_CONFLICT/);
  fs.utimesSync(file,1,1);
  await assert.rejects(jobs.submit("execute",{...args,idempotency_key:"same"}),/IDEMPOTENCY_CONFLICT/);
  const review=await jobs.submit("review",{...args,repo:"alias",wait_seconds:5});
  assert.equal(review.final_response,"final text");
  assert.equal(jobs.list(10,undefined,"alias").length,3);
});

test("MCP applies approval policies by grant and preserves sandbox modes for new and resumed threads",async t=>{
  const f=runtimeFixture(t);
  const {createReviewer}=await f.module("app-server-client");
  const {resetCodexServers}=await f.module("stdio");
  f.cleanups.push(resetCodexServers);
  const run=createReviewer(process.execPath);
  const owner=await mcpFixture(f,run);
  const legacy=await mcpFixture(f,run,undefined,undefined,false);
  const expected=[];
  for(const resume of [false,true]){
    for(const [rpc,mode] of [[owner,"execute"],[owner,"review"],[legacy,"review"]]){
      const ephemeral=mode==="review" && !resume;
      const response=await rpc("tools/call",{name:"codex_"+mode,arguments:{
        repo:"Target",prompt:"test approvals",thread_id:resume?threadId:undefined,
        ...(ephemeral?{ephemeral:true}:{}),wait_seconds:5
      }});
      const result=JSON.parse(response.result.content[0].text);
      assert.equal(result.status,"completed",JSON.stringify(result));
      assert.equal(result.final_response,"first\n\nfinal text");
      assert.equal(result.thread_id,ephemeral?null:threadId);
      const policy=rpc===owner?"on-request":"never";
      const reviewer=rpc===owner?"auto_review":undefined;
      const write=mode==="execute";
      expected.push(
        [resume?"thread/resume":"thread/start",policy,reviewer,write?"workspace-write":"read-only",resume?undefined:ephemeral],
        ["turn/start",policy,reviewer,write?"workspaceWrite":"readOnly",undefined]
      );
    }
  }
  const requests=fs.readFileSync(f.log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
  assert.ok(requests.filter(r=>r.method==="thread/resume").every(r=>r.params.excludeTurns===true));
  assert.deepEqual(requests.filter(r=>["thread/start","thread/resume","turn/start"].includes(r.method))
    .map(r=>[r.method,r.params.approvalPolicy,r.params.approvalsReviewer,r.params.sandbox??r.params.sandboxPolicy.type,r.params.ephemeral]),expected);
});

test("Guardian progress and adverse decisions are visible without exposing review payloads",async t=>{
  const f=runtimeFixture(t);
  const [{createReviewer},{Jobs},{resetCodexServers}]=await Promise.all([
    f.module("app-server-client"),f.module("jobs"),f.module("stdio")
  ]);
  const db=new DatabaseSync(":memory:");
  const jobs=new Jobs(db,createReviewer(process.execPath));
  f.cleanups.push(async()=>{await jobs.shutdown();await resetCodexServers();db.close();});
  for(const status of ["denied","timedOut"]){
    const {job_id}=await jobs.submit("review",{repo:"Target",prompt:"guardian "+status,autoReview:true,wait_seconds:0});
    const pending=await eventually(async()=>{
      const result=await jobs.get(job_id);
      return result.phase==="auto_review_started" && result;
    });
    assert.equal(pending.auto_review_status,undefined);
    assert.equal(pending.steps_completed,1);
    fs.writeFileSync(path.join(f.home,"decision-"+status),"");
    const decided=await eventually(async()=>{
      const result=await jobs.get(job_id);
      return result.phase==="auto_review_completed" && result;
    });
    assert.equal("auto_review_status" in decided,false);
    assert.ok(decided.last_activity_at>=pending.last_activity_at);
    assert.equal(decided.steps_completed,1);
    fs.writeFileSync(path.join(f.home,"finish-"+status),"");
    const done=await jobs.get(job_id,5);
    assert.equal(done.status,"completed");
    assert.equal(done.final_response,"final text");
    assert.equal(done.auto_review_status,status);
    assert.doesNotMatch(JSON.stringify(done),/private reviewer rationale/);
  }
});

test("full access follows the actual exposed thread root and workspace writes use private TEMP",async t=>{
  const f=runtimeFixture(t);
  const previous=process.env.ALLOW_FULL_ACCESS_REPOS;
  t.after(()=>{
    if(previous===undefined)delete process.env.ALLOW_FULL_ACCESS_REPOS;
    else process.env.ALLOW_FULL_ACCESS_REPOS=previous;
  });
  const {createReviewer}=await f.module("app-server-client");
  const {resetCodexServers}=await f.module("stdio");
  const {fullAccessProjects}=await f.module("projects");
  const {Jobs}=await f.module("jobs");
  const run=createReviewer(process.execPath);
  const db=new DatabaseSync(":memory:");
  const jobs=new Jobs(db,run);
  f.cleanups.push(async()=>{await jobs.shutdown();await resetCodexServers();db.close();});
  const resume={prompt:"full access",thread_id:threadId,full_access:true,wait_seconds:5};
  const requests=()=>fs.readFileSync(f.log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
  process.env.ALLOW_FULL_ACCESS_REPOS=" Fallback， missing, , ";
  assert.deepEqual(fullAccessProjects().unknown,["missing"]);
  await assert.rejects(jobs.submit("execute",resume),{message:"FULL_ACCESS_NOT_ALLOWED"});
  assert.equal(requests().some(r=>r.method==="thread/resume" || r.method==="turn/start"),false);
  process.env.ALLOW_FULL_ACCESS_REPOS=" ALIAS， Target ";
  assert.deepEqual([...fullAccessProjects().allowed.values()],["Target"]);
  await assert.rejects(jobs.submit("execute",{...resume,repo:"Fallback"}),{message:"THREAD_PROJECT_MISMATCH"});
  const granted=await jobs.submit("execute",{...resume,idempotency_key:"same"});
  assert.equal(granted.status,"completed");
  await assert.rejects(jobs.submit("execute",{...resume,full_access:false,idempotency_key:"same"}),/IDEMPOTENCY_CONFLICT/);
  const elevated=requests().find(r=>r.method==="thread/resume");
  assert.equal(elevated.params.cwd,fs.realpathSync.native(f.target));
  assert.equal(elevated.params.sandbox,"danger-full-access");
  assert.equal(elevated.params.approvalPolicy,"on-request");
  assert.equal(elevated.params.approvalsReviewer,"auto_review");
  assert.deepEqual(requests().find(r=>r.method==="turn/start").params.sandboxPolicy,{type:"dangerFullAccess"});
  await assert.rejects(jobs.submit("execute",{...resume,repo:"Fallback",thread_id:undefined}),/FULL_ACCESS_NOT_ALLOWED/);
  await run({mode:"execute",repo:"Target",prompt:"workspace temp"});
  const temp=fs.realpathSync.native(path.join(f.tempData,"sandbox-tmp"));
  const workspace=requests().filter(r=>r.method==="turn/start").at(-1);
  assert.deepEqual(workspace.temp,[temp,temp,temp]);
  assert.deepEqual(workspace.params.sandboxPolicy,{type:"workspaceWrite",writableRoots:[fs.realpathSync.native(f.target),temp],
    networkAccess:false,excludeTmpdirEnvVar:false,excludeSlashTmp:true});
  await run({mode:"review",repo:"Target",prompt:"read only",full_access:true,network_access:true});
  assert.deepEqual(requests().filter(r=>r.method==="turn/start").at(-1).params.sandboxPolicy,{type:"readOnly",networkAccess:true});
  fs.writeFileSync(path.join(f.home,"wrong-sandbox"),"");
  await assert.rejects(run({mode:"review",repo:"Target",prompt:"mismatch"}),/THREAD_SANDBOX_MISMATCH/);
});

test("deployment examples use port 9088 and the five recommended profiles",()=>{
  const example=name=>fs.readFileSync(new URL("../"+name,import.meta.url),"utf8");
  assert.match(example(".env.example"),/^PORT=9088$/m);
  assert.match(example("deploy/cloudflared-config.example.yml"),/^\s+service: http:\/\/127\.0\.0\.1:9088$/m);
  const profiles=JSON.parse(example("config/profiles.default.json"));
  assert.deepEqual(Object.fromEntries(Object.entries(profiles).map(([name,profile])=>[name,profile.reasoningEffort])),{
    default:"medium",coding:"medium",probe:"medium",review:"high",deep_review:"xhigh"
  });
});

test("named tunnel uses the bridge origin and port and rejects missing or unsupported origins",async t=>{
  const f=runtimeFixture(t);
  const deploy=path.join(f.home,"deploy");
  fs.mkdirSync(deploy);
  const script=path.join(deploy,"tunnel-settings.mjs");
  fs.copyFileSync(new URL("../deploy/tunnel-settings.mjs",import.meta.url),script);
  const {spawnSync}=await import("node:child_process");
  const env={...process.env};
  delete env.PUBLIC_BASE_URL;
  delete env.PORT;
  const run=(overrides={})=>spawnSync(process.execPath,[script],{env:{...env,...overrides},encoding:"utf8"});
  assert.notEqual(run().status,0);
  const defaults=run({PUBLIC_BASE_URL:"https://bridge.example.org"});
  assert.equal(defaults.status,0,defaults.stderr);
  assert.deepEqual(JSON.parse(defaults.stdout),{hostname:"bridge.example.org",bridge:9088});
  fs.writeFileSync(path.join(f.home,".env"),"PUBLIC_BASE_URL=https://bridge.example.org\nPORT=19244\n");
  const result=run();
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{hostname:"bridge.example.org",bridge:19244});
  for(const origin of ["http://bridge.example.org","https://bridge.example.org/path","https://bridge.example.org:8443","https://127.0.0.1"]){
    assert.notEqual(run({PUBLIC_BASE_URL:origin}).status,0);
  }
});

test("forked execution creates one named child and subsequent turns resume it",async t=>{
  const f=runtimeFixture(t);
  const {Jobs}=await f.module("jobs");
  const {createReviewer}=await f.module("app-server-client");
  const {threadManagement}=await f.module("thread-management");
  const db=new DatabaseSync(":memory:");
  const jobs=new Jobs(db,createReviewer(process.execPath),threadManagement(process.execPath).fork);
  f.cleanups.push(async()=>{await jobs.shutdown();db.close();});
  const parent=randomUUID();
  const args={repo:"Target",fork_from:{thread_id:parent,last_turn_id:"old",title:"branch"},prompt:"first",idempotency_key:"first",wait_seconds:5};
  const [first,replay]=await Promise.all([jobs.submit("execute",args),jobs.submit("execute",args)]);
  assert.equal(first.status,"completed",JSON.stringify(first));
  assert.equal(first.thread_id,threadId);
  assert.equal(first.job_id,replay.job_id);
  await assert.rejects(jobs.submit("execute",{...args,fork_from:{...args.fork_from,title:"different"}}),/IDEMPOTENCY_CONFLICT/);
  await assert.rejects(jobs.submit("execute",{...args,thread_id:parent}),/INVALID_FORK_REQUEST/);
  const invalid=await jobs.submit("execute",{...args,idempotency_key:"bad-anchor",fork_from:{...args.fork_from,last_turn_id:"missing"}});
  assert.equal(invalid.error_code,"UNKNOWN_TURN");
  const next=await jobs.submit("execute",{repo:"Target",thread_id:first.thread_id,prompt:"second",wait_seconds:5});
  assert.equal(next.status,"completed");
  assert.notEqual(next.job_id,first.job_id);
  const calls=fs.readFileSync(f.log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
  const params=method=>calls.filter(x=>x.method===method).map(x=>x.params);
  assert.deepEqual(params("thread/fork").map(p=>[p.threadId,p.lastTurnId,p.sandbox,p.approvalPolicy,p.approvalsReviewer]),
    [[parent,"old","workspace-write","on-request","auto_review"]]);
  assert.deepEqual(params("thread/name/set"),[{threadId,name:"[Gem][Fork] branch"}]);
  assert.deepEqual(params("turn/start").map(p=>p.threadId),[threadId,threadId]);
  const manage=threadManagement(process.execPath);
  const target={repo:"Target",thread_id:parent,last_turn_id:"old",title:"other sandbox"};
  await manage.fork(target);
  await manage.fork({...target,sandbox:"danger-full-access"});
  const forks=fs.readFileSync(f.log,"utf8").trim().split("\n").map(line=>JSON.parse(line))
    .filter(entry=>entry.method==="thread/fork").slice(-2);
  assert.deepEqual(forks.map(({params:p})=>[p.sandbox,p.approvalPolicy,p.approvalsReviewer]),[
    ["read-only","never",undefined],["danger-full-access","on-request","auto_review"]
  ]);
});

test("network access is sent on every turn and distinguishes execute requests",async t=>{
  const f=runtimeFixture(t);
  const [{Jobs},{createReviewer}]=await Promise.all([f.module("jobs"),f.module("app-server-client")]);
  const db=new DatabaseSync(path.join(f.home,"network.sqlite"));
  const jobs=new Jobs(db,createReviewer(process.execPath));
  f.cleanups.push(async()=>{await jobs.shutdown();db.close();});
  const execute={repo:"Target",thread_id:threadId,prompt:"same network prompt",wait_seconds:5};
  const disconnected=await jobs.submit("execute",{...execute,idempotency_key:"no-network"});
  const connected=await jobs.submit("execute",{...execute,network_access:true});
  assert.equal(disconnected.status,"completed");
  assert.equal(connected.status,"completed");
  assert.notEqual(disconnected.job_id,connected.job_id);
  assert.equal((await jobs.submit("execute",execute)).job_id,disconnected.job_id);
  await assert.rejects(jobs.submit("execute",{...execute,idempotency_key:"no-network",network_access:true}),/IDEMPOTENCY_CONFLICT/);
  assert.equal((await jobs.submit("execute",{...execute,prompt:"restore default"})).status,"completed");
  assert.equal((await jobs.submit("review",{...execute,network_access:true})).status,"completed");
  assert.equal((await jobs.submit("review",execute)).status,"completed");
  const policies=fs.readFileSync(f.log,"utf8").trim().split("\n").map(line=>JSON.parse(line))
    .filter(req=>req.method==="turn/start").map(req=>[req.params.sandboxPolicy.type,req.params.sandboxPolicy.networkAccess]);
  assert.deepEqual(policies,[["workspaceWrite",false],["workspaceWrite",true],["workspaceWrite",false],
    ["readOnly",true],["readOnly",false]]);
});

test("outline passes the app-server cursor and full history preserves the offset and anchor",async t=>{
  const f=runtimeFixture(t);
  const {createGetProject}=await f.module("start");
  const get=createGetProject(process.execPath);
  const args={repo:"alias",thread_id:threadId};
  const first=await get({...args,view:"outline",limit:1});
  assert.deepEqual(first.turns,[{turn_id:"new",turn_status:"completed",user_preview:"🌱".repeat(140),assistant_preview:"A".repeat(140)}]);
  assert.equal(first.next_cursor,"older");
  const second=await get({...args,view:"outline",limit:1,cursor:first.next_cursor});
  assert.equal(second.turns[0].turn_id,"old");
  assert.equal(second.next_cursor,null);
  const full=await get(args);
  assert.deepEqual(full.messages.slice(0,3).map(m=>m.turn_id),["old","old","new"]);
  const old=await get({...args,last_turns:1,anchor_turn_id:"old"});
  assert.deepEqual(old.messages.map(m=>m.text),["first","old response"]);
  await assert.rejects(get({...args,last_turns:1,anchor_turn_id:"missing"}),/UNKNOWN_TURN/);
  const requests=fs.readFileSync(f.log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
  assert.ok(requests.filter(r=>r.method==="thread/read").every(r=>!r.params.includeTurns));
  const pages=[];
  let offset=0,anchor;
  for(let n=0;n<5 && offset!==null;n++){
    const result=await get({...args,offset,last_turns:1,anchor_turn_id:anchor});
    anchor=result.anchor_turn_id;
    assert.equal(anchor,"new");
    pages.push(...result.messages.map(message=>message.text));
    if(result.next_offset!==null)assert.ok(result.next_offset>offset);
    offset=result.next_offset;
  }
  assert.equal(offset,null);
  assert.equal(pages.join(""),"🌱".repeat(180)+"progress"+"A".repeat(8000)+"\n\n"+"🌱".repeat(3400));
  assert.equal(pages[2],"A".repeat(8000)+"\n\n");
  assert.equal(full.messages.find(m=>m.text==="progress")?.phase,"commentary");
});

async function mcpFixture(f,review,start=async()=>({}),ops,full=true,updater,manage={},getProject=async()=>({})){
  const {createApp}=await f.module("mcp");
  const db=new DatabaseSync(path.join(f.home,full?"api.sqlite":"api-legacy.sqlite"));
  const base="https://fixture.example", access=randomUUID(), grantId=randomUUID();
  const app=createApp(db,base,review,start,getProject,manage,ops,updater);
  db.prepare("INSERT INTO grants VALUES(?,?,?,?)")
    .run(grantId,"client",null,Math.floor(Date.now()/1000)+60);
  if(full)db.prepare("INSERT INTO m1_grants VALUES(?)").run(grantId);
  db.prepare("INSERT INTO access VALUES(?,?,?,?)").run(
    createHash("sha256").update(access).digest("base64url"),grantId,base+"/mcp/v1",Math.floor(Date.now()/1000)+60
  );
  const server=app.listen(0,"127.0.0.1");
  f.cleanups.push(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await app.locals.jobs.shutdown();
    db.close();
  });
  await once(server,"listening");
  const rpc=async(method,params)=>{
    const response=await fetch("http://127.0.0.1:"+server.address().port+"/mcp/v1",{
      method:"POST",
      headers:{"content-type":"application/json",accept:"application/json, text/event-stream",
        authorization:"Bearer "+access,"mcp-protocol-version":"2025-11-25"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})
    });
    assert.equal(response.status,200);
    return response.json();
  };
  return rpc;
}

test("codex_start only opens sessions and codex_get_project handles projects, search and history",async t=>{
  const f=runtimeFixture(t);
  const opening=async input=>({mode:input.mode,repos:[]});
  const {createGetProject}=await f.module("start");
  const rpc=await mcpFixture(f,async()=>{},opening,undefined,true,undefined,{},createGetProject(process.execPath));
  const open=args=>rpc("tools/call",{name:"codex_start",arguments:args});
  assert.equal((await open({repo:"alias"})).result.structuredContent.mode,"chat");
  for(const args of [{query:"match"},{thread_id:threadId},{limit:5},{view:"outline"},{offset:1}]){
    const invalid=await open(args);
    assert.ok(invalid.result?.isError || invalid.error);
  }
  const call=async args=>{
    const {result}=await rpc("tools/call",{name:"codex_get_project",arguments:args});
    return JSON.parse(result.content[0].text);
  };
  assert.equal((await call({repo:"alias"})).name,"Target");
  assert.equal((await call({repo:"alias",limit:5})).name,"Target");
  assert.equal((await call({query:"match"})).query,"match");
  const history={repo:"alias",thread_id:threadId};
  const outline=await call({...history,view:"outline"});
  assert.equal(outline.next_cursor,"older");
  const older=await call({...history,view:"outline",cursor:outline.next_cursor});
  assert.equal(older.turns[0].turn_id,"old");
  assert.equal((await call({...history,last_turns:1})).anchor_turn_id,"new");
  assert.equal((await call({thread_id:threadId})).error,"UNKNOWN_REPO");
});

test("MCP result lookup and filtered lists share a read-only tool; thread actions require full access",async t=>{
  const f=runtimeFixture(t);
  const actions=[];
  const manage={
    fork:async input=>{actions.push(input);return {thread_id:"child"};},
    rename:async input=>{actions.push(input);return {title:input.title};}
  };
  const reviewer=async()=>({thread_id:threadId,final_response:"ok",truncated:false});
  const connect=async full=>{
    const rpc=await mcpFixture(f,reviewer,undefined,undefined,full,undefined,manage);
    return async(name,args)=>JSON.parse((await rpc("tools/call",{name,arguments:args})).result.content[0].text);
  };
  const call=await connect(true);
  const job=await call("codex_review",{repo:"Target",prompt:"test"});
  assert.equal((await call("codex_get_result",{job_id:job.job_id})).final_response,"ok");
  assert.equal((await call("codex_get_result",{}))[0].job_id,job.job_id);
  assert.equal("title" in (await call("codex_get_result",{}))[0],true);
  assert.deepEqual(await call("codex_get_result",{repo:"Fallback"}),[]);
  assert.deepEqual(await call("codex_get_result",{thread_id:randomUUID()}),[]);
  assert.equal((await call("codex_get_result",{repo:"alias",thread_id:threadId,limit:1})).length,1);
  const thread={repo:"Target",thread_id:threadId,title:"named"};
  assert.deepEqual(await call("codex_thread",{action:"fork",...thread}),{error:"INVALID_FORK_REQUEST"});
  const legacy=await connect(false);
  assert.deepEqual(await legacy("codex_thread",{action:"rename",...thread}),{error:"RELINK_REQUIRED"});
  assert.equal((await call("codex_thread",{action:"fork",...thread,last_turn_id:"anchor"})).thread_id,"child");
  assert.equal((await call("codex_thread",{action:"rename",...thread})).title,"named");
  assert.deepEqual(actions,[{...thread,last_turn_id:"anchor"},thread]);
});

test("MCP describes every parameter and aligns submit and result waits",async t=>{
  const f=runtimeFixture(t);
  const rpc=await mcpFixture(f,async()=>({thread_id:threadId,final_response:"ok",truncated:false}));
  const {result:{tools}}=await rpc("tools/list",{});
  assert.equal(tools.length,13);
  assert.ok(JSON.stringify(tools).length<15655);
  for(const {name,inputSchema} of tools){
    assert.equal(inputSchema.type,"object");
    assert.ok(Object.keys(inputSchema.properties).length);
    for(const [key,property] of Object.entries(inputSchema.properties))assert.ok(property.description,name+"."+key);
  }
  const schema=name=>tools.find(tool=>tool.name===name).inputSchema.properties;
  assert.deepEqual(Object.keys(schema("codex_start")).sort(),["include_rules","mode","repo"]);
  const project=tools.find(tool=>tool.name==="codex_get_project");
  assert.equal(project.annotations.readOnlyHint,true);
  assert.equal(project.annotations.destructiveHint,false);
  assert.deepEqual(Object.keys(schema("codex_get_project")).sort(),
    ["anchor_turn_id","cursor","last_turns","limit","offset","query","repo","thread_id","view"]);
  assert.equal(schema("codex_get_project").limit.default,20);
  assert.equal(schema("codex_get_project").view.default,"full");
  assert.deepEqual(schema("codex_thread").action.enum,["fork","rename"]);
  assert.equal(schema("codex_thread").title.maxLength,120);
  const {minimum,maximum,default:count}=schema("codex_get_result").limit;
  assert.deepEqual([minimum,maximum,count],[1,30,10]);
  assert.deepEqual(schema("codex_restart_server").scope.enum,["codex","bridge","update"]);
  for(const name of ["codex_review","codex_execute","codex_get_result"]){
    assert.equal(schema(name).wait_seconds.maximum,50);
    assert.equal(schema(name).wait_seconds.default,30);
  }
  assert.equal(schema("codex_review").network_access.default,false);
  assert.equal(schema("codex_execute").network_access.default,false);
  assert.equal(schema("codex_review").allow_parallel,undefined);
  assert.equal(schema("codex_execute").allow_parallel.default,false);
  assert.equal(schema("codex_review").full_access,undefined);
  assert.equal(schema("codex_execute").full_access.default,false);
  const call=(name,args)=>rpc("tools/call",{name,arguments:args});
  assert.ok((await call("codex_review",{prompt:"fixture",full_access:true})).result.isError);
  const denied=await call("codex_execute",{prompt:"fixture",full_access:true});
  assert.equal(JSON.parse(denied.result.content[0].text).error,"FULL_ACCESS_NOT_ALLOWED");
  for(const name of ["codex_review","codex_execute"]){
    const rejected=await call(name,{prompt:"fixture",wait_seconds:51});
    assert.ok(rejected.result?.isError || rejected.error);
  }
  const started=await call("codex_review",{prompt:"fixture",wait_seconds:50});
  const {job_id}=JSON.parse(started.result.content[0].text);
  const allowed=await call("codex_get_result",{job_id,wait_seconds:50});
  assert.equal(JSON.parse(allowed.result.content[0].text).final_response,"ok");
  const rejected=await call("codex_get_result",{job_id,wait_seconds:51});
  assert.ok(rejected.result?.isError || rejected.error);
});

test("template exemptions are segment-local across listing, reading and attachments",t=>{
  const root=fixture(t).home;
  const safe=[".env.example","cert.pem.example","config.key.Template","id_rsa.SAMPLE"];
  const forbidden=[".env",".env.local",".git/.env.example",".codex/auth.json",".env.private/config.key.template","cert.pem/.env.example"];
  for(const name of [...safe,...forbidden]){
    const file=path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,"fixture");
  }
  const files=listFiles(root,{}).entries.filter(e=>e.type==="file").map(e=>e.path);
  assert.deepEqual(files.sort(),safe.sort());
  for(const relative_path of safe){
    assert.equal(readFile(root,{relative_path}).content,"L1: fixture");
    assert.equal(attachments(root,"[[ATTACH_FILE: "+relative_path+"]]")[0].content,"L1: fixture");
  }
  for(const relative_path of forbidden){
    assert.throws(()=>readFile(root,{relative_path}),/blocked_sensitive_path/);
    assert.equal(attachments(root,"[[ATTACH_FILE: "+relative_path+"]]")[0].skipped_reason,"blocked_sensitive_path");
  }
});

test("directory noise defaults, explicit drill-down and optional exclusions apply through MCP",async t=>{
  const f=runtimeFixture(t);
  const dirs=["node_modules","Dist","build","out","target",".next","coverage","__pycache__","src/Generated","src/lib","src/extra"];
  for(const dir of dirs){
    fs.mkdirSync(path.join(f.target,dir),{recursive:true});
    fs.writeFileSync(path.join(f.target,dir,"test.txt"),"fixture");
  }
  const rpc=await mcpFixture(f,async()=>{});
  const call=async args=>(await rpc("tools/call",{name:"repo_list_files",arguments:{repo:"Target",...args}})).result;
  const files=async args=>JSON.parse((await call(args)).content[0].text).entries.map(e=>e.path).sort();
  assert.deepEqual(await files({}),["app-server","src","src/extra","src/extra/test.txt","src/lib","src/lib/test.txt"]);
  assert.deepEqual(await files({subdir:"Dist"}),["Dist/test.txt"]);
  assert.deepEqual(await files({subdir:"src/Generated"}),["src/Generated/test.txt"]);
  assert.ok((await call({subdir:"node_modules"})).isError);
  assert.deepEqual(await files({exclude:["SRC/EX","Lib","APP-SERVER"]}),["src"]);
  assert.deepEqual(await files({exclude:["TEST.txt"]}),["app-server","src","src/extra","src/lib"]);
  assert.ok((await call({exclude:Array(21).fill("x")})).isError);
});

test("search separators fit the page budget with no dangling or leading separator",t=>{
  const root=fixture(t).home;
  const relative_path="search.txt";
  fs.writeFileSync(path.join(root,relative_path),"hit\nhit\nno\nhit\n");
  const search=args=>readFile(root,{relative_path,search_query:"hit",context_lines:0,...args});
  assert.equal(search().content,"L1: hit\nL2: hit\n---\nL4: hit");
  assert.equal(search({with_line_numbers:false,max_chars:15}).content,"hit\nhit\n---\nhit");
  const first=search({with_line_numbers:false,max_chars:14});
  assert.equal(first.content,"hit\nhit");
  assert.equal(first.next_start_line,4);
  assert.equal(search({start_line:4}).content,"L4: hit");
  assert.equal(search({context_lines:1}).content,"L1: hit\nL2: hit\nL3: no\nL4: hit");
});

test("MCP pages heavily escaped file text before the response fallback",async t=>{
  const f=runtimeFixture(t);
  const rpc=await mcpFixture(f,async()=>({thread_id:threadId,final_response:"ok",truncated:false}));
  const line="\t\"\\\u001f".repeat(1800);
  const lines=Array.from({length:5},(_,i)=>i+line);
  const relative_path="escapes.txt";
  const file=path.join(f.target,relative_path);
  fs.writeFileSync(file,lines.join("\n"));
  const read=async args=>{
    const response=await rpc("tools/call",{name:"repo_read_file",arguments:{
      repo:"Target",relative_path,max_chars:40000,with_line_numbers:false,...args
    }});
    assert.ok(Buffer.byteLength(JSON.stringify(response))<=126*1024);
    assert.equal(response.result.isError,undefined);
    const page=JSON.parse(response.result.content[0].text);
    assert.equal(page.error,undefined);
    return page;
  };
  const first=await read({});
  assert.equal(first.truncated,true);
  assert.equal(first.has_more,true);
  assert.deepEqual(first.returned_range,[1,3]);
  assert.equal(first.next_start_line,4);
  const second=await read({start_line:first.next_start_line});
  assert.equal(second.truncated,false);
  assert.equal(second.has_more,false);
  assert.equal(second.next_start_line,null);
  assert.equal(first.content+"\n"+second.content,lines.join("\n"));
  fs.writeFileSync(file,"start\n"+line.repeat(5)+"\nlast");
  const beforeLongLine=await read({});
  assert.equal(beforeLongLine.content,"start");
  assert.equal(beforeLongLine.next_start_line,2);
  const partial=await read({start_line:beforeLongLine.next_start_line});
  assert.equal(partial.truncated,true);
  assert.equal(partial.has_more,true);
  assert.deepEqual(partial.returned_range,[2,2]);
  assert.equal(partial.next_start_line,3);
  assert.ok(partial.content.length>0 && partial.content.length<line.length*5);
  assert.ok(line.repeat(5).startsWith(partial.content));
  assert.equal((await read({start_line:partial.next_start_line})).content,"last");
});

test("MCP handoff writes serialize on a busy project while upload remains locked",async t=>{
  const f=runtimeFixture(t);
  const hold=Promise.withResolvers(), entered=Promise.withResolvers();
  const rpc=await mcpFixture(f,async(_input,signal)=>{
    entered.resolve();
    await Promise.race([hold.promise,new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}))]);
    return {thread_id:threadId,final_response:"ok",truncated:false};
  });
  const call=async(name,args)=>{
    const {result}=await rpc("tools/call",{name,arguments:{repo:"Target",...args}});
    return JSON.parse(result.content[0].text);
  };
  const job=await call("codex_execute",{prompt:"hold write lock",wait_seconds:0});
  assert.equal(job.status,"running");
  await entered.promise;
  try{
    const filename="draft.md";
    const saved=await call("repo_write_file",{filename,content:"draft",overwrite:false});
    assert.equal(saved.written_path,".ai-handoff/draft.md");
    const results=await Promise.all(["left","right"].map((new_text,i)=>call("repo_write_file",{
      repo:i?"alias":"Target",filename,expected_sha256:saved.sha256,edits:[{old_text:"draft",new_text}]
    })));
    assert.equal(results.filter(r=>r.written_path===saved.written_path).length,1,JSON.stringify(results));
    assert.deepEqual(results.find(r=>r.error),{error:"sha256_mismatch"});
    const disk=fs.readFileSync(path.join(f.target,saved.written_path),"utf8");
    assert.equal(createHash("sha256").update(disk).digest("hex"),results.find(r=>r.written_path).sha256);
    const busy=await call("repo_upload_url",{target_path:"out.txt"});
    assert.equal(busy.error,"REPO_BUSY");
    assert.equal(busy.running_writers[0].job_id,job.job_id);
  }finally{hold.resolve();}
  assert.equal((await call("codex_get_result",{job_id:job.job_id,wait_seconds:5})).status,"completed");
});

test("bridge restart preserves codex scope and rolls back preflight failure, then drains, deduplicates and launches",async t=>{
  const f=runtimeFixture(t);
  const {BridgePreflightError}=await f.module("jobs");
  const {bridgeRestartOperations}=await f.module("bridge-restart");
  const hold=Promise.withResolvers(), entered=Promise.withResolvers(), preflight=Promise.withResolvers(), launched=Promise.withResolvers();
  let probes=0, launches=0, aborted=false;
  const runtime={app_server:"reachable"};
  const receipts=bridgeRestartOperations(f.tempData);
  const rpc=await mcpFixture(f,async(input,signal)=>{
    if(input.prompt==="hold"){
      signal.addEventListener("abort",()=>{aborted=true;hold.resolve();},{once:true});
      await hold.promise;
      signal.throwIfAborted();
    }
    return {thread_id:threadId,final_response:"ok",truncated:false};
  },async()=>({runtime}),{
    ...receipts,
    async preflight(){
      if(++probes===1)throw new BridgePreflightError("Fixture preflight failure.");
      assert.ok(aborted);
      entered.resolve();
      await preflight.promise;
    },
    launch(){launches++;launched.resolve();}
  });
  f.cleanups.push(()=>{hold.resolve();preflight.resolve();});
  const call=async(name,args)=>{
    const {result}=await rpc("tools/call",{name,arguments:args});
    return JSON.parse(result.content[0].text);
  };
  const restart=args=>call("codex_restart_server",args);
  assert.deepEqual(await restart({}),{status:"restarted",runtime});
  assert.deepEqual(await restart({scope:"codex"}),{status:"restarted",runtime});
  assert.deepEqual(await restart({scope:"bridge",idempotency_key:"retry"}),{
    error:"BRIDGE_PREFLIGHT_FAILED",reason:"Fixture preflight failure."
  });
  const job=await call("codex_execute",{repo:"Target",prompt:"hold",wait_seconds:0});
  assert.deepEqual(await restart({scope:"bridge"}),{status:"busy",scope:"bridge",job_ids:[job.job_id]});
  const pending=restart({scope:"bridge",force:true,idempotency_key:"retry"});
  await entered.promise;
  const duplicate=restart({scope:"bridge",force:true,idempotency_key:"retry"});
  for(const [name,args] of [
    ["codex_execute",{prompt:"new job"}],
    ["codex_thread",{action:"fork",repo:"Target",thread_id:threadId,title:"child",last_turn_id:"old"}],
    ["codex_thread",{action:"rename",repo:"Target",thread_id:threadId,title:"name"}],
    ["repo_write_file",{repo:"Target",filename:"handoff.md",content:"test"}],
  ])assert.deepEqual(await call(name,args),{error:"SERVER_RESTARTING"});
  assert.equal(launches,0);
  assert.equal((await call("codex_get_result",{job_id:job.job_id})).status,"interrupted");
  preflight.resolve();
  const result=await pending;
  assert.equal(result.status,"restarting");
  assert.equal(result.preflight,"passed");
  assert.deepEqual(await duplicate,result);
  await launched.promise;
  assert.deepEqual(bridgeRestartOperations(f.tempData).accepted("retry"),result);
  assert.deepEqual(await restart({scope:"bridge",idempotency_key:"retry"}),result);
  assert.equal(probes,2);
  assert.equal(launches,1);
});

test("restart scheduling waits for HTTP finish and only runs once",async t=>{
  const f=runtimeFixture(t);
  const {EventEmitter}=await import("node:events");
  const {afterHttpResponse}=await f.module("mcp");
  const response=new EventEmitter();
  let calls=0;
  afterHttpResponse(response,()=>calls++);
  assert.equal(calls,0);
  response.emit("finish");
  response.emit("finish");
  assert.equal(calls,1);
});

test("log prefixes follow local line starts across writes, CRLF and split UTF-8",()=>{
  let time=new Date(2026,0,2,3,4,5);
  const prefix=createLogPrefixer(()=>time);
  const write=text=>prefix(Buffer.from(text)).toString();
  const stamp="[2026-01-02 03:04:05] ";
  assert.equal(write(""),"");
  assert.equal(write("single\n"),stamp+"single\n");
  assert.equal(write("one\r\ntwo\n\nthree"),stamp+"one\r\n"+stamp+"two\n"+stamp+"\n"+stamp+"three");
  assert.equal(write(""),"");
  assert.equal(write(" more\r")," more\r");
  time=new Date(2026,10,12,13,14,15);
  assert.equal(write("\nnext\n"),"\n[2026-11-12 13:14:15] next\n");
  const bytes=Buffer.from("日志\n");
  assert.equal(Buffer.concat([prefix(bytes.subarray(0,1)),prefix(bytes.subarray(1))]).toString(),
    "[2026-11-12 13:14:15] 日志\n");
  assert.equal(write(""),"");
});

const logStamp=/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /;
test("bridge fatal errors timestamp every stack line once on stderr and in daemon logs",t=>{
  const f=runtimeFixture(t);
  // Fail the preflight guard before any data directory or listener is opened.
  for(const daemon of [false,true]){
    const env={...process.env,PORT:"1"};
    const logs=path.join(f.home,"logs");
    if(daemon)env.CODEX_BRIDGE_DAEMON_LOG_DIR=logs;
    else delete env.CODEX_BRIDGE_DAEMON_LOG_DIR;
    const args=daemon?["--input-type=module","-e",'process.argv[2]="--preflight";void import("./dist/index.js");']:
      [path.join(f.dist,"index.js"),"--preflight"];
    const child=spawnSync(process.execPath,["--no-warnings",...args],{cwd:f.home,env,encoding:"utf8",windowsHide:true,timeout:10000});
    assert.equal(child.status,1,child.stderr);
    const output=daemon?fs.readFileSync(path.join(logs,"service-error.log"),"utf8"):child.stderr;
    if(daemon)assert.equal(child.stderr,"");
    assert.match(output,/Preflight requires a private temporary instance/);
    assert.ok(output.endsWith("\n"));
    const lines=output.trimEnd().split(/\r?\n/);
    assert.ok(lines.length>1);
    for(const line of lines){
      assert.match(line,logStamp);
      assert.doesNotMatch(line.replace(logStamp,""),logStamp);
    }
  }
});

test("compiled preflight reloads .env and keeps the configured data directory isolated",async t=>{
  const f=runtimeFixture(t);
  const envKeys=["PUBLIC_BASE_URL","PORT","CODEX_EXE","DEFAULT_REPO"];
  const previous=Object.fromEntries(envKeys.map(key=>[key,process.env[key]]));
  for(const key of envKeys)delete process.env[key];
  t.after(()=>{for(const key of envKeys)if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];});
  const envFile=path.join(f.home,".env");
  const rules=path.join(f.home,"config","gemini-instructions.md");
  const {loadBridgeEnv,bridgeChildEnv}=await f.module("runtime");
  const {bridgeRestartOperations}=await f.module("bridge-restart");
  process.env.CODEX_EXE=process.execPath;
  fs.writeFileSync(rules,"Fixture workflow rules.");
  fs.writeFileSync(envFile,"PUBLIC_BASE_URL=https://old.example\nPORT=19224\nDEFAULT_REPO=Missing\n");
  loadBridgeEnv();
  assert.equal(bridgeChildEnv().DEFAULT_REPO,undefined);
  assert.equal(bridgeChildEnv().CODEX_EXE,process.execPath);
  const ops=bridgeRestartOperations(f.tempData);
  await assert.rejects(ops.preflight(),{message:"BRIDGE_PREFLIGHT_FAILED",reason:"Bridge configuration validation failed."});
  fs.writeFileSync(envFile,"PUBLIC_BASE_URL=https://new.example\nPORT=19224\nDEFAULT_REPO=Target\n");
  const profileFile=path.join(f.home,"config","profiles.json");
  const full=fs.readFileSync(path.join(f.home,"config","profiles.default.json"),"utf8");
  fs.writeFileSync(profileFile,full);
  await ops.preflight();
  assert.equal(fs.readFileSync(profileFile,"utf8"),full);
  assert.equal(fs.existsSync(profileFile+".bak"),false);
  fs.unlinkSync(profileFile);
  await ops.preflight();
  assert.equal(fs.existsSync(f.tempData),false);
  assert.ok(fs.readFileSync(f.log,"utf8").includes('"method":"model/list"'));
});

test("ctl manages its verified fixture and issues codes only through the private control channel",async t=>{
  const f=runtimeFixture(t);
  const data=path.join(f.home,"managed");
  const env={...process.env,AUTO_UPDATE_ENABLED:"false",UPDATE_NOTIFY_ENABLED:"false",CODEX_BRIDGE_DATA_DIR:data,PORT:"0",CODEX_EXE:process.execPath,
    PUBLIC_BASE_URL:"https://fixture.example"};
  for(const key of Object.keys(env))if(/^(OAUTH_STATIC_|DEFAULT_REPO$)/i.test(key))delete env[key];
  const envFile=path.join(f.home,".env");
  fs.writeFileSync(envFile,"DEFAULT_REPO=Fallback\n");
  fs.writeFileSync(path.join(f.home,"config","gemini-instructions.md"),"Fixture rules.");
  const ctl=(...args)=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[path.join(f.dist,"cli-ctl.js"),...args],{cwd:f.home,env,windowsHide:true});
    let stdout="",stderr="";
    child.stdout.on("data",chunk=>{stdout+=chunk;});
    child.stderr.on("data",chunk=>{stderr+=chunk;});
    child.once("error",reject);
    child.once("close",code=>resolve({code,stdout,stderr}));
  });
  const {bridgeHealth,callInstance,readInstance}=await f.module("instance");
  f.cleanups.push(async()=>{if(readInstance(data))await ctl("stop");});
  const run=async(...args)=>{
    const result=await ctl(...args);
    assert.equal(result.code,0,result.stderr);
    return result.stdout;
  };
  assert.match(await run("start"),/Bridge running \(PID \d+\)/);
  const first=readInstance(data);
  assert.equal(await bridgeHealth(first.port),"bridge");
  assert.match(await run("status"),/healthz OK/);
  assert.notEqual((await ctl("start")).code,0);
  const origin="http://127.0.0.1:"+first.port;
  const redirect_uri="https://oauth-redirect.googleusercontent.com/a/fixture";
  const registration=await fetch(origin+"/oauth/register",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({redirect_uris:[redirect_uri]})});
  const {client_id}=await registration.json();
  const parameters=new URLSearchParams({client_id,redirect_uri,response_type:"code",
    code_challenge_method:"S256",code_challenge:"A".repeat(43)});
  const approval=await fetch(origin+"/oauth/authorize?"+parameters);
  assert.equal(approval.status,200);
  const html=await approval.text();
  const requestId=/name="request_id" value="([A-F0-9]{12})"/.exec(html)[1];
  const publicRoute=await fetch(origin+"/approval-code/"+requestId,{method:"POST"});
  assert.equal(publicRoute.status,404);
  await assert.rejects(callInstance(data,first,{approvalRequest:"000000000000"}),/Connection request unavailable/);
  const code=await callInstance(data,first,{approvalRequest:requestId});
  assert.match(code,/^[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(fs.existsSync(path.join(data,"owner-password.txt")),false);
  const logs=await run("logs","-n","50");
  assert.match(logs,/service\.log/);
  assert.match(logs,/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] Listening at /m);
  assert.equal(logs.includes(code),false);
  assert.match(await run("restart"),/Bridge running \(PID \d+\)/);
  const second=readInstance(data);
  assert.notEqual(second.token,first.token);
  const access=randomUUID(),grantId=randomUUID(),expires=Math.floor(Date.now()/1000)+60;
  const db=new DatabaseSync(path.join(data,"oauth.sqlite"));
  try {
    db.prepare("INSERT INTO grants VALUES(?,?,?,?)").run(grantId,"client",null,expires);
    db.prepare("INSERT INTO m1_grants VALUES(?)").run(grantId);
    db.prepare("INSERT INTO access VALUES(?,?,?,?)").run(createHash("sha256").update(access).digest("base64url"),
      grantId,env.PUBLIC_BASE_URL+"/mcp/v1",expires);
  }finally{db.close();}
  const bridgeRestart=async port=>{
    const res=await fetch("http://127.0.0.1:"+port+"/mcp/v1",{
      method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream",
        authorization:"Bearer "+access,"mcp-protocol-version":"2025-11-25"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"codex_restart_server",
        arguments:{scope:"bridge",idempotency_key:"restart-fixture"}}})
    });
    return JSON.parse((await res.json()).result.content[0].text);
  };
  fs.writeFileSync(envFile,"DEFAULT_REPO=Missing\n");
  assert.equal((await bridgeRestart(second.port)).error,"BRIDGE_PREFLIGHT_FAILED");
  assert.equal(readInstance(data).token,second.token);
  fs.writeFileSync(envFile,"DEFAULT_REPO=Target\n");
  const acknowledged=await bridgeRestart(second.port);
  assert.equal(acknowledged.status,"restarting");
  assert.equal(acknowledged.pid,second.pid);
  const replacement=await eventually(async()=>{
    const instance=readInstance(data);
    return instance && instance.token!==second.token && await bridgeHealth(instance.port)==="bridge" && instance;
  });
  assert.deepEqual(await bridgeRestart(replacement.port),acknowledged);
  assert.equal(readInstance(data).token,replacement.token);
  assert.match(await run("stop"),/Bridge stopped/);
  assert.equal(readInstance(data),undefined);
  assert.match(await run("status"),/Bridge is stopped/);
});

test("same-repo busy summaries include parallel writers after the default writer finishes",async t=>{
  const f=runtimeFixture(t);
  const gates=[Promise.withResolvers(),Promise.withResolvers()];
  const rpc=await mcpFixture(f,async input=>{
    input.activity("working","turn",{note:"private note"});
    await gates[input.thread_id?0:1].promise;
    return {thread_id:input.thread_id??randomUUID(),final_response:"done",truncated:false};
  });
  const call=async(name,args)=>JSON.parse((await rpc("tools/call",{name,arguments:args})).result.content[0].text);
  const execute=args=>call("codex_execute",{repo:"Target",wait_seconds:0,...args});
  try{
    const a=await execute({thread_id:threadId,prompt:"private prompt",title:"任务 A"});
    const busy=await execute({prompt:"B"});
    assert.equal(busy.error,"REPO_BUSY");
    const elapsed_ms=busy.running_writers[0].elapsed_ms;
    assert.ok(Number.isInteger(elapsed_ms) && elapsed_ms>=0);
    assert.deepEqual(busy.running_writers,[{job_id:a.job_id,thread_id:threadId,title:"任务 A",phase:"working",elapsed_ms}]);
    assert.equal((await execute({thread_id:threadId,prompt:"same",allow_parallel:true})).error,"THREAD_BUSY");
    const b=await execute({prompt:"B\nprivate",allow_parallel:true});
    assert.equal(b.status,"running");
    assert.equal((await execute({prompt:"C"})).running_writers.length,2);
    gates[0].resolve();
    assert.equal((await call("codex_get_result",{job_id:a.job_id,wait_seconds:5})).status,"completed");
    for(const blocked of [await execute({prompt:"C"}),await call("repo_upload_url",{repo:"Alias",target_path:"out.txt"})]){
      assert.equal(blocked.error,"REPO_BUSY");
      assert.deepEqual(blocked.running_writers.map(w=>[w.job_id,w.thread_id,w.title]),[[b.job_id,null,"B"]]);
    }
    gates[1].resolve();
    await call("codex_get_result",{job_id:b.job_id,wait_seconds:5});
  }finally{for(const gate of gates)gate.resolve();}
});

test("old writer index migrates and both claim and turn/start see the other writer",async t=>{
  const f=runtimeFixture(t);
  const {Jobs}=await f.module("jobs");
  const {createReviewer}=await f.module("app-server-client");
  const db=new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,thread TEXT,root TEXT,mode TEXT,status TEXT,started INTEGER,ended INTEGER,idem TEXT UNIQUE,fingerprint TEXT,signature TEXT,result TEXT NOT NULL);
    CREATE TABLE job_metadata(id TEXT PRIMARY KEY,repo TEXT,profile TEXT,thread_action TEXT,model_used TEXT);
    CREATE UNIQUE INDEX writer ON jobs(root) WHERE status='running' AND mode='execute'`);
  const {directoryKey}=await f.module("projects");
  db.prepare("INSERT INTO jobs(id,root,mode,status,started,result) VALUES('old',?,'execute','running',?,'{}')").run(directoryKey(f.target),Date.now());
  const jobs=new Jobs(db,createReviewer(process.execPath));
  f.cleanups.push(async()=>{await jobs.shutdown();db.close();});
  assert.equal(db.prepare("SELECT parallel FROM jobs").get().parallel,0);
  db.exec("INSERT INTO job_metadata(id,title) VALUES('old','原任务')");
  const failed=await jobs.submit("execute",{thread_id:threadId,prompt:"claim",wait_seconds:5});
  assert.equal(failed.error,"REPO_BUSY");
  assert.equal(failed.running_writers[0].job_id,"old");
  const args={repo:"Target",prompt:"new work",allow_parallel:true,idempotency_key:"parallel-test",wait_seconds:5};
  const result=await jobs.submit("execute",args);
  assert.equal(result.title,"[Gem] new work",JSON.stringify(result));
  assert.equal((await jobs.submit("execute",args)).job_id,result.job_id);
  const diffProfile=await jobs.submit("execute",{repo:"Target",prompt:"new work",allow_parallel:true,profile:"review",wait_seconds:5});
  assert.notEqual(diffProfile.job_id,result.job_id);
  await assert.rejects(jobs.submit("execute",{...args,allow_parallel:false}),/IDEMPOTENCY_CONFLICT/);
  const text=fs.readFileSync(f.log,"utf8").trim().split("\n").map(line=>JSON.parse(line)).find(r=>r.method==="turn/start").params.input[0].text;
  assert.match(text,/^new work[\s\S]*用户已明确授权并发[\s\S]*原任务[\s\S]*避免覆盖/);
  assert.ok(!text.includes(result.job_id));
  assert.equal(args.prompt,"new work");
});

test("legacy job keys and filters remain compatible, and repo CLI recovers a stale lock",async t=>{
  const f=runtimeFixture(t);
  const {Jobs}=await f.module("jobs");
  const db=new DatabaseSync(path.join(f.home,"legacy.sqlite"));
  f.cleanups.push(()=>db.close());
  const jobs=new Jobs(db,async()=>{assert.fail("The legacy job should be found");});
  const signature=fields=>createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  const real=fs.realpathSync.native(f.target);
  const key=process.platform==="win32"?real.toLowerCase():real;
  const fingerprint=signature([key,null,"old prompt"]);
  db.prepare("INSERT INTO jobs(id,thread,root,mode,status,started,ended,idem,fingerprint,signature,result) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
    "legacy",null,key,"execute","completed",Date.now(),Date.now(),"legacy-key",fingerprint,
    signature([fingerprint,undefined,undefined,undefined,undefined]),'{"final_response":"old result"}'
  );
  assert.equal(jobs.list(10,undefined," Alias ")[0].job_id,"legacy");
  const args={repo:"alias",prompt:"old prompt",wait_seconds:0};
  assert.equal((await jobs.submit("execute",args)).job_id,"legacy");
  assert.equal((await jobs.submit("execute",{...args,idempotency_key:"legacy-key"})).job_id,"legacy");

  const {resolveProjectPath}=await f.module("projects");
  const env={...process.env,DEFAULT_REPO:" ALIAS "};
  assert.equal(execFileSync(process.execPath,["--input-type=module","-e",
    "import {resolveProjectPath} from "+JSON.stringify(pathToFileURL(path.join(f.dist,"projects.js")).href)+"; console.log(await resolveProjectPath());"
  ],{env,encoding:"utf8"}).trim(),real);
  assert.equal(await resolveProjectPath("alias"),real);
  const lock=f.repos+".lock";
  fs.writeFileSync(lock,"");fs.utimesSync(lock,1,1);
  const cli=(...args)=>execFileSync(process.execPath,[path.join(f.dist,"cli-repos.js"),...args],{encoding:"utf8"});
  cli("add"," New ",f.target);
  assert.ok(Object.hasOwn(JSON.parse(cli("list")).config,"New"));
  cli("remove"," NEW ");
  assert.equal(fs.existsSync(lock),false);
  await assert.rejects(resolveProjectPath("NEW"),/UNKNOWN_REPO/);
});

test("startup uses project .env and a data directory lock prevents a second recovery",async t=>{
  const f=runtimeFixture(t);
  const data=path.join(f.home,"bridge-data");
  const conflicting=path.join(f.home,"other-data");
  fs.writeFileSync(path.join(f.home,".env"),"CODEX_BRIDGE_DATA_DIR="+JSON.stringify(data.replaceAll("\\","/"))+"\n");
  fs.writeFileSync(path.join(f.target,".env"),"CODEX_BRIDGE_DATA_DIR="+JSON.stringify(conflicting.replaceAll("\\","/"))+"\n");
  const launch=()=>{
    const env={...process.env,AUTO_UPDATE_ENABLED:"false",UPDATE_NOTIFY_ENABLED:"false",CODEX_EXE:process.execPath,PORT:"0",PUBLIC_BASE_URL:"https://fixture.example"};
    for(const key of Object.keys(env)){
      if(/^(CODEX_BRIDGE_DATA_DIR|OAUTH_STATIC_)/i.test(key))delete env[key];
    }
    const child=spawn(process.execPath,[path.join(f.dist,"index.js")],{cwd:f.target,env,windowsHide:true});
    const closed=once(child,"close");
    let stdout="",stderr="";
    child.stdout.on("data",chunk=>{stdout+=chunk;});
    child.stderr.on("data",chunk=>{stderr+=chunk;});
    f.cleanups.push(async()=>{
      if(child.exitCode===null && child.signalCode===null)child.kill("SIGKILL");
      await closed;
    });
    return {child,closed,stdout:()=>stdout,stderr:()=>stderr};
  };
  const profileFile=path.join(f.home,"config","profiles.json");
  const full=fs.readFileSync(path.join(f.home,"config","profiles.default.json"),"utf8");
  fs.writeFileSync(profileFile,full);
  const first=launch();
  await eventually(()=>first.stdout().includes("Listening at"));
  const lines=first.stdout().trimEnd().split(/\r?\n/);
  for(const line of lines)assert.match(line,logStamp);
  assert.ok(lines.some(line=>line.replace(logStamp,"").startsWith("Listening at ")));
  assert.equal(fs.existsSync(profileFile),false);
  assert.equal(fs.readFileSync(profileFile+".bak","utf8"),full);
  assert.equal(fs.existsSync(conflicting),false);
  if(process.platform!=="win32"){
    assert.equal(fs.statSync(data).mode&0o777,0o700);
    assert.equal(fs.statSync(path.join(data,"bridge-instance.json")).mode&0o777,0o600);
  }
  const db=new DatabaseSync(path.join(data,"oauth.sqlite"));
  f.cleanups.push(()=>db.close());
  db.prepare("INSERT INTO jobs(id,thread,root,mode,status,started,ended,idem,fingerprint,signature,result) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
    "still-running",null,null,"review","running",Date.now(),null,null,null,null,"{}"
  );
  const status=()=>db.prepare("SELECT status FROM jobs WHERE id='still-running'").get().status;
  const second=launch();
  const [rejected]=await second.closed;
  assert.notEqual(rejected,0);
  assert.match(second.stderr(),/already uses this data directory/);
  assert.equal(status(),"running");
  first.child.kill("SIGKILL");
  await first.closed;
  const replacement=launch();
  await eventually(()=>replacement.stdout().includes("Listening at"));
  assert.equal(status(),"interrupted");
  replacement.child.kill("SIGTERM");
  await replacement.closed;
});

test("app-server shutdown times out and stops its owned process tree",{
  timeout:15000
},async t=>{
  const f=fixture(t);
  const {withAppServer}=await import("../dist/stdio.js");
  fs.writeFileSync(path.join(f.home,"app-server"),String.raw`
    import {spawn} from "node:child_process";
    import {writeFileSync} from "node:fs";
    writeFileSync("parent-pid",String(process.pid));
    process.on("SIGTERM",()=>writeFileSync("parent-term",""));
    spawn(process.execPath,["-e",'require("node:fs").writeFileSync("child-pid",String(process.pid)); process.on("SIGTERM",()=>require("node:fs").writeFileSync("child-term","")); setInterval(()=>{},500);']);
    setInterval(()=>{},500);
  `);
  await assert.rejects(withAppServer(process.execPath,f.home,undefined,700,()=>assert.fail("No initialize response expected")),
    /APP_SERVER_TIMEOUT/);
  if(process.platform==="win32"){
    for(const file of ["parent-pid","child-pid"]){
      const pid=Number(fs.readFileSync(path.join(f.home,file),"utf8"));
      assert.throws(()=>process.kill(pid,0),{code:"ESRCH"});
    }
    return;
  }
  assert.ok(fs.existsSync(path.join(f.home,"parent-term")));
  assert.ok(fs.existsSync(path.join(f.home,"child-term")));
});

test("projectless threads are discoverable and operate only inside their existing isolated workspace",async t=>{
  const f=runtimeFixture(t);
  const initial=process.cwd(), oldHome=process.env.CODEX_HOME;
  process.chdir(f.fallback);
  const home=path.join(f.home,"codex-home");
  process.env.CODEX_HOME=home;
  const root=path.join(f.home,"isolated");
  const child=path.join(root,"session");
  const escape=path.join(root,"escape");
  const realTarget=path.join(f.home,"Other");
  for(const dir of [home,root,child,realTarget])fs.mkdirSync(dir);
  t.after(()=>{
    if(oldHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;
  });
  f.cleanups.push(()=>process.chdir(initial));
  fs.symlinkSync(realTarget,escape,"junction");
  fs.copyFileSync(path.join(f.fallback,"app-server"),path.join(child,"app-server"));
  const toml=path.join(home,"config.toml");
  fs.writeFileSync(toml,`[desktop]
projectlessWorkspaceRoot = ${JSON.stringify(root)} # local
`);
  const configure=mode=>fs.writeFileSync(f.repos,JSON.stringify({mode,repos:{Target:f.target}}));
  configure("all");
  const makeThread=(id,cwd)=>({id,cwd,name:id,status:{type:"idle"},updatedAt:1790000000});
  fs.writeFileSync(path.join(f.home,"rpc.json"),JSON.stringify({
    target:child,threadId,threadRoots:{bad:escape,root},
    listPages:[[makeThread("escape",escape),makeThread("parent",root),makeThread("real",f.target)],
      [makeThread(threadId,child)], [makeThread("ignored",realTarget)], [makeThread("page4",child)]]
  }));
  const {resetCodexServers}=await f.module("stdio");
  f.cleanups.push(resetCodexServers);
  const projects=await f.module("projects");
  assert.equal(projects.projectlessWorkspaceRoot(),fs.realpathSync.native(root));
  assert.ok(projects.isProjectlessDirectory(child));
  assert.equal(projects.isProjectlessDirectory(root),false);
  assert.equal(projects.isProjectlessDirectory(escape),false);
  fs.writeFileSync(toml,`[desktop]
projectless_workspace_root = '${root}'
`);
  assert.equal(projects.projectlessWorkspaceRoot(),fs.realpathSync.native(root));
  await assert.rejects(projects.resolveProjectPath("无项目"),/PROJECTLESS_NOT_BROWSABLE/);
  const {createGetProject,createStart}=await f.module("start");
  const getProject=createGetProject(process.execPath);
  const start=createStart(process.execPath);
  const listing=await start({include_rules:false});
  assert.deepEqual(listing.repos.map(p=>p.name),["Target"]);
  assert.deepEqual(listing.recent_threads.map(x=>x.repo),["Target","无项目"]);
  assert.equal((await start({repo:"projectless",include_rules:false})).recent_threads.length,1);
  const recent=await getProject({repo:"无项目"});
  assert.equal(recent.name,"无项目");
  assert.equal(recent.recent_threads[0].thread_id,threadId);
  const full=await getProject({repo:"无项目",thread_id:threadId,offset:2});
  assert.equal(full.messages[0].text,"rst");
  const outline=await getProject({repo:"无项目",thread_id:threadId,view:"outline"});
  assert.equal(outline.next_cursor,"older");
  for(const bad of ["bad","root"])await assert.rejects(getProject({repo:"无项目",thread_id:bad}),/THREAD_PROJECT_MISMATCH/);

  const {parseQueuePermissions}=await f.module("desktop-queue");
  const isolatedPolicy={approval_policy:"never",sandbox_policy:{type:"workspaceWrite",
    writableRoots:[child],excludeTmpdirEnvVar:true,excludeSlashTmp:true}};
  assert.equal(parseQueuePermissions(isolatedPolicy,child,true).scoped,true);
  assert.equal(parseQueuePermissions({...isolatedPolicy,approval_policy:"on-request"},child,true).scoped,false);
  assert.equal(parseQueuePermissions({...isolatedPolicy,sandbox_policy:{type:"dangerFullAccess"}},child,true).scoped,false);
  assert.equal(parseQueuePermissions({...isolatedPolicy,sandbox_policy:{...isolatedPolicy.sandbox_policy,writableRoots:[root]}},child,true).scoped,false);
  const {createReviewer}=await f.module("app-server-client");
  const {Jobs}=await f.module("jobs");
  const {threadManagement}=await f.module("thread-management");
  const {registerTools}=await f.module("tools");
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const manage=threadManagement(process.execPath);
  const jobs=new Jobs(db,createReviewer(process.execPath),manage.fork);
  const callbacks=new Map();
  registerTools({registerTool(name,_config,callback){callbacks.set(name,callback);}},jobs,start,true,getProject,manage);
  for(const tool of ["repo_list_files","repo_read_file","repo_write_file"]){
    const response=await callbacks.get(tool)({repo:"无项目",relative_path:"app-server",filename:"test",content:"test"});
    assert.equal(JSON.parse(response.content[0].text).error,"PROJECTLESS_NOT_BROWSABLE");
  }
  for(const mode of ["review","execute"]){
    await assert.rejects(jobs.submit(mode,{repo:"无项目",prompt:"new"}),/PROJECTLESS_REQUIRES_THREAD/);
  }
  for(const repo of [undefined,"无项目"]){
    await assert.rejects(jobs.submit("execute",{repo,thread_id:threadId,prompt:"full",full_access:true}),/FULL_ACCESS_NOT_ALLOWED/);
    const result=await jobs.submit("review",{repo,thread_id:threadId,prompt:"resume",wait_seconds:5,autoReview:true});
    assert.equal(result.final_response,"final text");
    assert.equal(result.repo,"无项目");
  }
  const forked=await jobs.submit("execute",{repo:"无项目",fork_from:{thread_id:threadId,last_turn_id:"new",title:"branch"},prompt:"work",wait_seconds:5});
  assert.equal(forked.status,"completed");
  assert.equal(jobs.list(10,undefined,"projectless").length,3);
  assert.equal((await manage.rename({repo:"无项目",thread_id:threadId,title:"renamed"})).title,"renamed");
  assert.equal((await manage.fork({repo:"无项目",thread_id:threadId,last_turn_id:"new",title:"branch"})).title,"[Gem][Fork] branch");
  for(const bad of ["bad","root"]){
    await assert.rejects(manage.rename({repo:"无项目",thread_id:bad,title:"no"}),/THREAD_PROJECT_MISMATCH/);
    await assert.rejects(jobs.submit("review",{repo:"无项目",thread_id:bad,prompt:"no"}),/THREAD_PROJECT_MISMATCH/);
  }
  const requests=fs.readFileSync(f.log,"utf8").trim().split("\n").map(JSON.parse);
  const sandboxed=requests.filter(r=>["thread/fork","thread/resume","turn/start"].includes(r.method));
  assert.ok(sandboxed.length>=3);
  assert.ok(sandboxed.every(r=>projects.directoryKey(r.params.cwd)===projects.directoryKey(child) && r.params.approvalPolicy==="never"));
  assert.ok(requests.filter(r=>r.method==="thread/list").every(r=>r.params.cwd===undefined));

  configure("allowlist");
  assert.equal((await start({include_rules:false})).recent_threads.some(x=>x.repo==="无项目"),false);
  await assert.rejects(getProject({repo:"无项目",thread_id:threadId}),/UNKNOWN_REPO/);
  await assert.rejects(manage.fork({repo:"无项目",thread_id:threadId,last_turn_id:"new",title:"no"}),/UNKNOWN_REPO/);
});

test("MCP update scope rejects busy work, drains on force and returns version metadata",async t=>{
  const f=runtimeFixture(t);
  const {Updater,updateResult}=await f.module("updater");
  let installs=0,preflights=0,launches=0;
  const ops={preflight:async()=>{preflights++;},launch:()=>{launches++;}};
  const updater=new Updater(undefined,async(_,preflight)=>{
    installs++;
    await preflight();
    return updateResult("restarting","fixture",{version:"0.8.0",schemaVersion:LOCAL_SCHEMA_VERSION + 1});
  });
  const review=async(_,signal)=>new Promise((_,reject)=>{
    signal.addEventListener("abort",()=>reject(Error("APP_SERVER_CANCELLED")));
  });
  const rpc=await mcpFixture(f,review,undefined,ops,true,updater);
  const call=async(name,args)=>{
    const {result}=await rpc("tools/call",{name,arguments:args});
    return JSON.parse(result.content[0].text);
  };
  const job=await call("codex_review",{repo:"Target",prompt:"hold",wait_seconds:0});
  const update=force=>call("codex_restart_server",{scope:"update",force,idempotency_key:"key"});
  const busy=await update(false);
  assert.equal(busy.status,"busy");
  assert.deepEqual(busy.job_ids,[job.job_id]);
  assert.equal(installs,0);
  assert.deepEqual(await update(true),{status:"restarting",scope:"update",from_version:LOCAL_VERSION,
    to_version:"0.8.0",requires_schema_sync:true,message:"fixture"});
  await eventually(()=>launches===1);
  assert.equal(installs,1);
  assert.equal(preflights,1);
  assert.equal((await call("codex_get_result",{job_id:job.job_id})).status,"interrupted");
});
