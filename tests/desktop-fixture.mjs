import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as delay} from "node:timers/promises";
import {configuredBridge} from "./config-fixture.mjs";

// A real stdio peer in the temporary project. No desktop account or service is used.
function peer(){
  const cwd=process.cwd();
  createInterface({input:process.stdin}).on("line",line=>{
    const {id,method,params:p}=JSON.parse(line);
    if(id===undefined)return;
    fs.appendFileSync("events.jsonl",line+"\n");
    const emit=o=>console.log(JSON.stringify(o));
    const reply=result=>emit({id,result});
    const thread={id:p.threadId??"test-thread",cwd,status:{type:"idle"},name:"sample"};
    switch(method){
      case "model/list": return reply({data:[{id:"fixture-model",model:"canonical",isDefault:true,
        defaultReasoningEffort:"low",supportedReasoningEfforts:[{reasoningEffort:"low"}],inputModalities:["text"]}]});
      case "thread/read":return reply({thread:{...thread,forkedFromId:thread.id==="branch"?"parent":null}});
      case "thread/turns/list":return reply({data:[{id:"pivot",status:"completed"}]});
      case "thread/fork":return reply({thread:{...thread,id:"branch"},sandbox:{type:"readOnly"}});
      case "thread/resume":
      case "thread/start":return reply({thread,cwd,model:p.model});
      case "turn/start":{
        const turn={id:"turn",status:"completed"};
        reply({turn});
        if(p.input[0].text.startsWith("hold"))return;
        const params={threadId:p.threadId,turnId:turn.id,turn,item:{id:"item",type:"agentMessage",text:"ok"}};
        emit({method:"item/completed",params});
        emit({method:"turn/completed",params});
        return;
      }
      default:return reply({});
    }
  });
}

async function setup(t){
  let jobs,db;
  const previous=process.env.CODEX_BRIDGE_DATA_DIR;
  t.after(async()=>{
    await jobs?.shutdown();
    db?.close();
    if(previous===undefined)delete process.env.CODEX_BRIDGE_DATA_DIR;
    else process.env.CODEX_BRIDGE_DATA_DIR=previous;
  });
  const fixture=configuredBridge(t);
  const {resolveProjectPath}=await fixture("projects");
  const cwd=await resolveProjectPath("pic");
  process.env.CODEX_BRIDGE_DATA_DIR=path.join(cwd,"data");
  fs.writeFileSync(path.join(cwd,"app-server"),
    'import fs from "node:fs";import {createInterface} from "node:readline";('+peer.toString()+')();');
  const {Jobs}=await fixture("jobs");
  const {createReviewer}=await fixture("app-server-client");
  const {threadManagement}=await fixture("thread-management");
  db=new DatabaseSync(":memory:");
  const manage=threadManagement(process.execPath);
  jobs=new Jobs(db,createReviewer(process.execPath),manage.fork);

  const events=method=>fs.readFileSync(path.join(cwd,"events.jsonl"),"utf8").trim().split("\n")
    .map(line=>JSON.parse(line)).filter(e=>e.method===method).map(e=>e.params);
  const submit=async(mode,args={})=>{
    const job=await jobs.submit(mode,{repo:"pic",prompt:"test",...args});
    if(args.wait_seconds!==0)assert.equal(job.status,"completed",JSON.stringify(job));
    return job;
  };
  return {jobs,manage,events,submit};
}

export async function resume(t){
  const {submit,events}=await setup(t);
  const first=await submit("review",{title:"test"});
  assert.equal(first.title,"[Gem] test");
  const second=await submit("review",{thread_id:first.thread_id});
  assert.equal(second.thread_id,first.thread_id);
  assert.equal(events("thread/resume")[0].threadId,first.thread_id);
  assert.deepEqual(events("turn/start").map(p=>[p.model,p.effort]),[["canonical","low"],["canonical","low"]]);
  assert.equal(events("model/list").length,1);
}
export async function permissions(t){
  const {submit,events,jobs}=await setup(t);
  const {thread_id}=await submit("review");
  assert.equal((await jobs.restart(false,async()=>({}))).status,"restarted");
  await submit("execute",{thread_id});
  await submit("review",{thread_id});
  assert.deepEqual(events("turn/start").map(p=>p.sandboxPolicy.type),["readOnly","workspaceWrite","readOnly"]);
}
export async function cancel(t){
  const {submit,jobs}=await setup(t);
  let job=await submit("review",{prompt:"hold",wait_seconds:0});
  const end=Date.now()+8000;
  while(!job.thread_id && Date.now()<end){await delay(30);job=await jobs.get(job.job_id);}
  assert.ok(job.thread_id);
  assert.equal((await jobs.cancel(job.job_id)).status,"interrupted");
  assert.equal((await submit("review",{thread_id:job.thread_id})).thread_id,job.thread_id);
}
export async function ephemeral(t){
  const {submit,jobs,events}=await setup(t);
  const result=await submit("review",{ephemeral:true,profile:"probe"});
  assert.equal(result.thread_id,null);
  assert.equal(result.final_response,"ok");
  assert.equal(jobs.list(1)[0].thread_action,"new_ephemeral");
  assert.equal(events("thread/start")[0].ephemeral,true);
  assert.deepEqual(events("thread/name/set"),[]);
}
export async function branch(t){
  const {submit,manage,events}=await setup(t);
  const child=await manage.fork({repo:"pic",thread_id:"parent",last_turn_id:"pivot",title:"branch"});
  assert.equal(child.title,"[Gem][Fork] branch");
  assert.equal(events("thread/fork")[0].lastTurnId,"pivot");
  const renamed=await manage.rename({repo:"pic",thread_id:child.thread_id,title:"renamed"});
  assert.equal(renamed.title,"[Gem][Fork] renamed");
  assert.equal((await submit("review",{thread_id:child.thread_id})).thread_id,"branch");
}
