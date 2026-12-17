import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {execFileSync} from "node:child_process";
import {createServer} from "node:http";
import {once} from "node:events";
import {setImmediate as tick} from "node:timers/promises";
import {DatabaseSync} from "node:sqlite";
import {configuredBridge} from "./config-fixture.mjs";
import {modelCatalog,selectModel} from "../dist/models.js";
import {compareVersions,ReleaseFeed,releaseNotices} from "../dist/release.js";
import {updateSettings} from "../dist/runtime.js";
import {createProxyResolver} from "../dist/release-proxy.js";
import {Updater,UPDATE_INTERVAL_MS,UPDATE_RETRY_DELAYS_MS,installRelease,updateResult} from "../dist/updater.js";
import {LOCAL_VERSION,LOCAL_SCHEMA_VERSION} from "../dist/version.js";
import {Jobs} from "../dist/jobs.js";

const read=name=>fs.readFileSync(new URL("../"+name,import.meta.url),"utf8");
const defaults=JSON.parse(read("config/profiles.default.json"));
const settings=updateSettings({});
const release={version:"0.8.0",tag:"v0.8.0",schemaVersion:LOCAL_SCHEMA_VERSION,requiresMigration:false,summary:"fixture"};
const getFeed=(m=release,options=settings)=>new ReleaseFeed(options,async()=>Response.json(m));
const simple="检测到 Codex Remote MCP 有新版本，回复「更新」可自动升级。";
const sync="检测到 Codex Remote MCP 有新版本，回复「更新」可自动升级。完成后在gemini页面打开左下角[设置] - [Developer Mode] - [Sync schema] 即可立刻生效";
const localSync="检测到 Codex Remote MCP 有新版本（含工具参数变更），回复「更新」可自动升级。完成后请刷新或重连本地 MCP 客户端以同步最新工具定义。";
const migrateOnly="检测到 Codex Remote MCP 有新版本（涉及配置迁移），回复「更新」可确认升级，升级后无需 Sync schema。";
const localMigrateOnly="检测到 Codex Remote MCP 有新版本（涉及配置迁移），回复「更新」可确认升级。";
const pausedLocal="检测到 Codex Remote MCP 有新版本，但本地代码存在未提交改动或自定义提交，已暂停自动更新（如需升级请手动合并）。";

async function profileFixture(t){
  const fixture=configuredBridge(t);
  const {projectRoot}=await fixture("runtime");
  assert.match(path.basename(projectRoot),/^bridge-fixture-/);
  const file=path.join(projectRoot,"config","profiles.json");
  const write=v=>fs.writeFileSync(file,typeof v==="string"?v:JSON.stringify(v));
  return {fixture,file,write,projectRoot,...await fixture("config")};
}

test("default and optional profiles reload independently, merge fields and replace whole fallback arrays",async t=>{
  const {profiles,file,write,archiveLegacyFullProfiles}=await profileFixture(t);
  fs.unlinkSync(file);
  assert.deepEqual(profiles(),defaults);
  write({});
  assert.deepEqual(profiles(),defaults);
  write({coding:{reasoningEffort:"high"},probe:{fallbacks:[]},custom:{model:"local",reasoningEffort:"low"}});
  assert.deepEqual(profiles(),{...defaults,coding:{...defaults.coding,reasoningEffort:"high"},
    probe:{...defaults.probe,fallbacks:[]},custom:{model:"local",reasoningEffort:"low"}});
  const changed=structuredClone(defaults);
  changed.coding.model="new-coding";
  fs.writeFileSync(path.join(path.dirname(file),"profiles.default.json"),JSON.stringify(changed));
  assert.equal(profiles().coding.model,"new-coding");
  const {deep_review,...partial}=defaults;
  write(partial);
  archiveLegacyFullProfiles();
  assert.equal(fs.existsSync(file),true);
  assert.equal(profiles().coding.model,defaults.coding.model);
  for(const value of ["","{","null","[]",{coding:{effort:"low"}},{coding:{model:" "}},
    {coding:{reasoningEffort:"maximum"}},{coding:{fallbacks:[{}]}},{custom:{model:"incomplete"}}]){
    write(value);
    assert.throws(profiles);
    assert.throws(archiveLegacyFullProfiles);
    assert.ok(fs.existsSync(file));
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(profiles);
});

test("full legacy migration is explicit and preserves both original and timestamped backups",async t=>{
  const {profiles,file,write,archiveLegacyFullProfiles}=await profileFixture(t);
  const legacy=Object.fromEntries(Object.keys(defaults).map(k=>[k,{model:"old-"+k}]));
  write(legacy);
  assert.equal(profiles().default.model,"old-default");
  assert.ok(!fs.existsSync(file+".bak"));
  archiveLegacyFullProfiles();
  assert.deepEqual(profiles(),defaults);
  assert.deepEqual(JSON.parse(fs.readFileSync(file+".bak")),legacy);
  write(defaults);
  archiveLegacyFullProfiles();
  const backup=fs.readdirSync(path.dirname(file)).find(n=>/^profiles\.json\.\d+\.bak$/.test(n));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(file),backup))),defaults);
  assert.deepEqual(JSON.parse(fs.readFileSync(file+".bak")),legacy);
});

const model=(name,extra={})=>({id:"id-"+name,model:name,defaultReasoningEffort:"medium",
  supportedReasoningEfforts:["low","medium"].map(reasoningEffort=>({reasoningEffort})),inputModalities:["text"],...extra});

test("model/list deduplicates cyclic cursors, caches success for ten minutes and tolerates failures",async t=>{
  const cursors=[];
  const rpc={request:async(method,{cursor})=>{
    assert.equal(method,"model/list");
    cursors.push(cursor);
    return {data:[model("m"+cursor)],nextCursor:cursor==="a"?"b":"a"};
  }};
  t.mock.timers.enable({apis:["Date"],now:1000});
  const list=()=>modelCatalog("mock","",undefined,rpc);
  assert.equal((await list()).length,3);
  await list();
  assert.deepEqual(cursors,[null,"a","b"]);
  t.mock.timers.tick(600000);
  await list();
  assert.equal(cursors.length,6);
  const absent=await modelCatalog("failed","",undefined,{request:async()=>{throw Error("APP_SERVER_TIMEOUT");}});
  assert.deepEqual(selectModel(defaults.review,absent),{model:"gpt-6.3-astra",reasoningEffort:"high"});
});

test("model resolution uses canonical names, lower effort, ordered candidates, image support and visible defaults",()=>{
  const p={model:"id-preferred",reasoningEffort:"xhigh",fallbacks:[
    {model:"a",reasoningEffort:"low"},{model:"b",reasoningEffort:"medium"}]};
  const other=model("other",{isDefault:true});
  const list=[other,model("b",{inputModalities:["text","image"]}),model("a"),model("preferred")];
  assert.deepEqual(selectModel(p,list),{model:"preferred",reasoningEffort:"medium"});
  assert.deepEqual(selectModel(p,list.slice(0,-1)),{model:"a",reasoningEffort:"low"});
  assert.deepEqual(selectModel(p,list,{local_images:["x"]}),{model:"b",reasoningEffort:"medium"});
  assert.deepEqual(selectModel(p,[model("secret",{hidden:true,isDefault:true}),other]),{model:"other",reasoningEffort:"medium"});
  assert.throws(()=>selectModel(p,[other],{local_images:["x"]}),/NO_COMPATIBLE_MODEL/);
  assert.throws(()=>selectModel(p,[model("unrelated")]),/NO_COMPATIBLE_MODEL/);
  assert.throws(()=>selectModel(p,list,{model_override:"missing"}),/NO_COMPATIBLE_MODEL/);
  assert.throws(()=>selectModel(p,list,{reasoning_effort:"high"}),/NO_COMPATIBLE_MODEL/);
  const input=Object.freeze({model_override:"id-b",reasoning_effort:"low"});
  assert.deepEqual(selectModel(p,list,input),{model:"b",reasoningEffort:"low"});
  assert.deepEqual(selectModel(p,[],input),{model:"id-b",reasoningEffort:"low"});
});

test("no compatible model fails before fork and internal selections preserve desktop queue eligibility",async t=>{
  const {fixture}=await profileFixture(t);
  const {Jobs}=await fixture("jobs");
  const {ReviewError}=await fixture("app-server-client");
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  let forks=0,sends=0;
  const run=async input=>{
    assert.equal(input.selection.model,"resolved");
    throw new ReviewError("THREAD_BUSY","parent","THREAD_BUSY");
  };
  run.select=async(_,input)=>selectModel(defaults.coding,[model("resolved",{isDefault:true})],input);
  run.queue={submit:async(input,cwd,id,signal,cb)=>{
    assert.equal(input.model_override,undefined);
    assert.equal(input.reasoning_effort,undefined);
    sends++;
    cb.record({cwd,client_id:id,thread_id:"parent",model:input.selection.model});
  },track:async()=>({final_response:"queued"})};
  const jobs=new Jobs(db,run,async()=>{forks++;});
  const mismatch=await jobs.submit("execute",{repo:"pic",prompt:"test",model_override:"missing",
    fork_from:{thread_id:"parent",last_turn_id:"anchor",title:"fork"}});
  assert.equal(mismatch.error_code,"NO_COMPATIBLE_MODEL");
  assert.equal(forks,0);
  const input=Object.freeze({repo:"pic",thread_id:"parent",prompt:"next"});
  const result=await jobs.submit("review",input);
  assert.equal(result.delivery,"desktop_queue");
  assert.equal(result.model_used,"resolved");
  assert.equal(sends,1);
  assert.ok(!("model_override" in input || "reasoning_effort" in input));
});

test("release metadata, semver ordering, schema gates and locked deployment copy",()=>{
  const m=JSON.parse(read("release-manifest.json"));
  assert.equal(m.version,LOCAL_VERSION);
  assert.equal(m.tag,"v"+LOCAL_VERSION);
  assert.equal(m.schemaVersion,LOCAL_SCHEMA_VERSION);
  assert.equal(m.requiresMigration,false);
  assert.ok(m.summary.length > 0);
  assert.equal(JSON.parse(read("package-lock.json")).packages[""].version,LOCAL_VERSION);
  for(const [a,b] of [["0.10.0","0.9.8"],["1.0.0","0.99.99"],["1.0.0","1.0.0-rc.1"],["1.0.0-rc.10","1.0.0-rc.2"]]){
    assert.equal(compareVersions(a,b),1);
    assert.equal(compareVersions(b,a),-1);
  }
  assert.equal(compareVersions("1.2.3+build","1.2.3"),0);
  assert.throws(()=>compareVersions("1.02.3","1.2.3"));
  assert.equal(UPDATE_INTERVAL_MS,21600000);
  assert.deepEqual(releaseNotices(settings,m),[]);
  assert.equal(releaseNotices(settings,{...release,schemaVersion:LOCAL_SCHEMA_VERSION + 1})[0].message,sync);
  assert.equal(releaseNotices(settings,{...release,schemaVersion:LOCAL_SCHEMA_VERSION + 1},false,"local")[0].message,localSync);
  assert.equal(releaseNotices(settings,{...release,requiresMigration:true})[0].message,migrateOnly);
  assert.equal(releaseNotices(settings,{...release,requiresMigration:true},false,"local")[0].message,localMigrateOnly);
  assert.equal(releaseNotices(settings,release,"DIRTY_WORKTREE")[0].code,"UPDATE_PAUSED_LOCAL_CHANGES");
  assert.equal(releaseNotices(settings,release,"DIRTY_WORKTREE")[0].message,pausedLocal);
  assert.equal(releaseNotices(settings,release,true)[0].message,simple);
  const prompt=read("DEPLOY_PROMPT.md");
  const lines=prompt.split(/\r?\n/);
  for(const line of [
    "### 阶段二：确认接入方式与核对默认配置",
    "**第一块：需要你确认（1 项）**",
    "**接入方式**（请二选一）：",
    "1. **仅本地编程 Agent 直连（最简，免域名与公网隧道）**：只用于本机 Antigravity、Claude Code、Cursor、DeepSeek Harness 等本地 Agent 接入 Codex 协同，无需公网入口与 Gemini 账号。",
    "2. **远程接入 Gemini 网页端**（请先打开 `https://gemini.google.com/usage?hl=en` 确认页面右上角能看到 **`+ Custom`** 按钮，再选一种公网 HTTPS 入口并确认域名）：",
    "**第二块：以下将按默认配置自动完成**",
    "- **本地端口与登录自启**：使用探测到的首个空闲端口（默认从 `9088` 起），并开启登录自启。",
    "- **模型档位**：默认自动同步最新推荐模型策略，持续兼容最新模型，无需手动维护。",
    "- **自动更新与更新提醒**：默认开启自动更新（无需手动确认的新版本自动升级）与更新提醒（每 6 小时检测一次最新 Release）。",
    "- **项目访问与默认项目**：自动同步 Codex 全部项目（`all` 模式），默认项目为「<推荐项目名>」。",
    "以上默认配置如需更改或了解详情，直接告诉我即可。"
  ])assert.ok(lines.includes(line),line);
  assert.doesNotMatch(prompt,/默认即可|4 项决策|profiles\.json/);
});

test("release GET uses ETag, follows HTTPS redirects only, ignores failures and never runs remote commands",async t=>{
  let count=0,body=JSON.stringify({...release,command:"ignored"});
  const server=createServer((req,res)=>{
    count++;
    assert.equal(req.method,"GET");
    if(count===1){res.writeHead(302,{location:"https://mirror.example/asset"});return res.end();}
    if(count===3){
      assert.equal(req.headers["if-none-match"],'"v1"');
      res.writeHead(304);return res.end();
    }
    res.writeHead(count===4?503:200,{etag:'"v1"'});res.end(body);
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  const feed=new ReleaseFeed(settings,(url,init)=>fetch("http://127.0.0.1:"+server.address().port+url.pathname,init));
  assert.deepEqual(await feed.refresh(),release);
  assert.deepEqual(await feed.refresh(),release);
  assert.equal(await feed.refresh(),undefined);
  for(body of ["{",JSON.stringify({...release,tag:"v1"}),JSON.stringify({...release,version:"BAD",tag:"vBAD"})," ".repeat(65537)]){
    assert.equal(await feed.refresh(),undefined);
  }
  assert.deepEqual(feed.latest,release);
  let calls=0;
  const redirect=new ReleaseFeed(settings,async()=>{calls++;return new Response(null,{status:302,headers:{location:"http://invalid"}});});
  assert.equal(await redirect.refresh(),undefined);
  assert.equal(calls,1);
  assert.equal(await new ReleaseFeed(settings,async()=>{throw Error("timeout");}).refresh(),undefined);
});

test("proxy discovery respects environment precedence, NO_PROXY domains, IPs and ports",async()=>{
  const env={HTTPS_PROXY:"first:80",https_proxy:"second:80",HTTP_PROXY:"third:80",http_proxy:"fourth:80"};
  let probes=0;
  const resolve=createProxyResolver(env,"win32",async()=>{probes++;return "";});
  const route=async host=>(await resolve(new URL("https://"+host)))?.hostname;
  for(const key of Object.keys(env)){
    assert.equal(await route("example.org"),env[key].split(":")[0]);
    if(key!=="http_proxy")delete env[key];
  }
  env.NO_PROXY=".example.com,other.net:443,192.0.2.5,[::1]:8443";
  for(const name of ["example.com","A.example.com","sub.other.net","192.0.2.5","[::1]:8443"])assert.equal(await route(name),undefined);
  for(const name of ["notexample.com","other.net:8443","192.0.2.51","[::1]"])assert.equal(await route(name),"fourth");
  delete env.NO_PROXY;
  env.no_proxy="*";
  assert.equal(await route("example.org"),undefined);
  assert.equal(probes,0);
});

test("system proxies parse Windows overrides and macOS exceptions and cache results for 60 seconds",async t=>{
  t.mock.timers.enable({apis:["Date"],now:1});
  const url=new URL("https://example.org/");
  let calls=0;
  const windows=createProxyResolver({},"win32",async()=>{
    calls++;
    if(calls===2)throw Error("probe failed");
    return " ProxyEnable    REG_DWORD    0x1\r\n ProxyServer    REG_SZ    http=web:80;https=secure:3128\r\n ProxyOverride    REG_SZ    <local>;*.lan;node-*.org:8443\r\n";
  });
  assert.equal((await windows(url)).host,"secure:3128");
  for(const host of ["localbox","app.lan","node-a.org:8443"])assert.equal(await windows(new URL("https://"+host)),undefined);
  t.mock.timers.tick(59999);
  assert.equal((await windows(url)).host,"secure:3128");
  assert.equal(calls,1);
  t.mock.timers.tick(1);
  assert.equal(await windows(url),undefined);
  assert.equal(await windows(url),undefined);
  assert.equal(calls,2);
  const single=createProxyResolver({},"win32",async()=>"ProxyEnable REG_DWORD 1\nProxyServer REG_SZ localhost:7891");
  assert.equal((await single(url)).host,"localhost:7891");
  for(const enabled of [0,1]){
    const mac=createProxyResolver({},"darwin",async()=>"HTTPEnable : 1\nHTTPProxy : web\nHTTPPort : 3128\nHTTPSEnable : "+enabled+
      "\nHTTPSProxy : secure\nHTTPSPort : 8080\nExceptionsList : <array> {\n 0 : *.lan\n 1 : localhost\n}");
    assert.equal((await mac(url)).host,enabled?"secure:8080":"web:3128");
    assert.equal(await mac(new URL("https://box.lan")),undefined);
  }
});

test("proxy fallback restarts at the original URL with a fresh deadline and sanitized diagnostics",async t=>{
  const proxy=new URL("http://privateUser:secretPass@proxy.invalid:8080");
  const logs=[];
  t.mock.method(console,"warn",(...args)=>logs.push(args.join(" ")));
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  const deadlines=[];
  t.mock.method(AbortSignal,"timeout",ms=>{deadlines.push(ms);return timeout(ms);});
  for(const [expected,fail] of [
    ["ECONNREFUSED",()=>{throw Object.assign(Error(proxy.href),{code:"ECONNREFUSED"});}],
    ["timeout",()=>{throw new DOMException(proxy.href,"TimeoutError");}],
    ["HTTP 502",()=>new Response(null,{status:502})],
    ["invalid_manifest",()=>Response.json({tag:"oops"})],
    ["manifest_too_large",()=>new Response(" ".repeat(65537))],
    ["invalid_redirect",()=>new Response(null,{status:302,headers:{location:"http://example.org"}})]
  ]){
    const requests=[];
    const feed=new ReleaseFeed(settings,async(url,{signal},via)=>{
      requests.push([url.href,via,signal]);
      if(!via)return Response.json(release);
      return requests.length===1?new Response(null,{status:302,headers:{location:"https://cdn.invalid/file"}}):fail();
    },()=>proxy);
    assert.deepEqual(await feed.refresh(),release);
    assert.deepEqual(requests.map(([url,via])=>[url,via]),[[settings.url,proxy],["https://cdn.invalid/file",proxy],[settings.url,undefined]]);
    assert.equal(requests[0][2],requests[1][2]);
    assert.notEqual(requests[1][2],requests[2][2]);
    assert.ok(logs.at(-1).includes("proxy: "+expected));
  }
  assert.deepEqual(deadlines,Array(12).fill(15_000));
  assert.doesNotMatch(logs.join(" "),/privateUser|secretPass|proxy\.invalid/);
});

test("direct and bypass routes never duplicate a request; redirect exceptions and the hop cap apply",async t=>{
  const logs=[];
  t.mock.method(console,"warn",msg=>logs.push(msg));
  for(const env of [{},{HTTPS_PROXY:"proxy:80",NO_PROXY:"github.com"}]){
    const routes=[];
    const feed=new ReleaseFeed(settings,async(_,init,proxy)=>{routes.push(proxy);return new Response(null,{status:503});},
      createProxyResolver(env,"linux"));
    assert.equal(await feed.refresh(),undefined);
    assert.deepEqual(routes,[undefined]);
    assert.match(logs.at(-1),/direct: HTTP 503/);
  }
  const routes=[];
  const feed=new ReleaseFeed(settings,async(url,init,proxy)=>{
    routes.push(proxy?.hostname);
    return url.hostname==="github.com"?new Response(null,{status:302,headers:{location:"https://cdn.invalid"}}):Response.json(release);
  },createProxyResolver({HTTPS_PROXY:"proxy:80",no_proxy:"cdn.invalid"},"linux"));
  assert.deepEqual(await feed.refresh(),release);
  assert.deepEqual(routes,["proxy",undefined]);
  const reverseRoutes=[];
  const reverseFeed=new ReleaseFeed(settings,async(url,init,proxy)=>{
    reverseRoutes.push(proxy?.hostname);
    return url.hostname==="github.com"?new Response(null,{status:302,headers:{location:"https://cdn.invalid"}}):Response.json(release);
  },createProxyResolver({HTTPS_PROXY:"proxy:80",no_proxy:"github.com"},"linux"));
  assert.deepEqual(await reverseFeed.refresh(),release);
  assert.deepEqual(reverseRoutes,[undefined,"proxy"]);
  let calls=0;
  const loop=new ReleaseFeed(settings,async()=>{calls++;return new Response(null,{status:302,headers:{location:"/again"}});});
  assert.equal(await loop.refresh(),undefined);
  assert.equal(calls,6);
});

test("native CONNECT sends proxy auth only to the proxy and rejects a failed tunnel",async t=>{
  const server=createServer();
  let connect;
  server.on("connect",(req,socket)=>{
    connect=[req.url,req.headers["proxy-authorization"],req.headers.authorization];
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  const host="127.0.0.1:"+server.address().port,logs=[];
  t.mock.method(console,"warn",msg=>logs.push(msg));
  const feed=new ReleaseFeed({...settings,url:"https://"+host+"/file"},undefined,()=>new URL("http://proxyUser:p%40ss@"+host));
  assert.equal(await feed.refresh(),undefined);
  assert.deepEqual(connect,[host,"Basic "+Buffer.from("proxyUser:p@ss").toString("base64"),undefined]);
  assert.match(logs[0],/proxy: CONNECT HTTP 502/);
  assert.match(logs[1],/direct:/);
  assert.doesNotMatch(logs.join(" "),/proxyUser|p@ss|p%40ss|Basic/);
});

function probeClock(t){
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:1000});
  const logs=[];
  t.mock.method(console,"warn",msg=>logs.push(msg));
  return {logs,advance:async ms=>{t.mock.timers.tick(ms);await tick();}};
}

test("second round success cancels retries and schedules exactly one idle update",async t=>{
  const {advance,logs}=probeClock(t);
  assert.deepEqual(UPDATE_RETRY_DELAYS_MS,[30_000,30_000,300_000]);
  const calls=[];
  let installs=0;
  const feed=new ReleaseFeed(settings,async(_,init,via)=>{
    calls.push(via?.hostname??"direct");
    return calls.length<=2?new Response(null,{status:502}):Response.json(release);
  },()=>new URL("http://proxy"));
  const updater=new Updater(feed);
  t.after(()=>updater.stop());
  const jobs={idle:()=>true,restartBridge:async()=>{installs++;return {status:"up_to_date"};}};
  updater.start(jobs,{});
  updater.start(jobs,{});
  await tick();
  assert.deepEqual(calls,["proxy","direct"]);
  assert.match(logs.at(-1),/round 1.*30000 ms/);
  assert.deepEqual(updater.notices(),[]);
  await advance(29_999);
  assert.equal(calls.length,2);
  await advance(1);
  assert.deepEqual(calls,["proxy","direct","proxy"]);
  assert.equal(installs,1);
  await advance(600_000);
  assert.equal(calls.length,3);
  assert.equal(installs,1);
});

test("four failed rounds stop, notices cool down, and a missing manifest triggers one nonblocking pull",async t=>{
  const {advance,logs}=probeClock(t);
  const gate=Promise.withResolvers(),times=[];
  const feed=new ReleaseFeed({...settings,auto:false},async()=>{
    times.push(Date.now()-1000);
    if(times.length===5)return gate.promise;
    throw Error("offline");
  });
  const updater=new Updater(feed);
  t.after(()=>updater.stop());
  updater.start({},{});
  await tick();
  for(const delay of [30_000,30_000,300_000]){
    assert.deepEqual(updater.notices(),[]);
    await advance(delay);
  }
  assert.deepEqual(times,[0,30_000,60_000,360_000]);
  assert.match(logs.at(-1),/round 4.*cancelling/);
  assert.deepEqual(updater.notices(),[]);
  await advance(299_999);
  assert.deepEqual(updater.notices(),[]);
  await advance(1);
  assert.equal(times.length,4);
  assert.deepEqual(updater.notices(),[]);
  assert.deepEqual(updater.notices(),[]);
  await tick();
  assert.equal(times.length,5);
  const active=feed.refresh();
  assert.equal(active,feed.refresh());
  await advance(300_000);
  updater.notices();
  await tick();
  assert.equal(times.length,5);
  gate.resolve(Response.json(release));
  await active;
  await tick();
  assert.equal(updater.notices()[0].message,simple);
  await advance(300_000);
  assert.equal(times.length,5);
});

test("stop clears periodic, retry and idle timers and prevents late work",async t=>{
  const {advance}=probeClock(t);
  let probes=0,idleChecks=0;
  const gate=Promise.withResolvers();
  const updaters=["retry","idle","pending"].map(kind=>{
    const updater=new Updater(new ReleaseFeed(settings,async()=>{
      probes++;
      if(kind==="pending")return gate.promise;
      if(kind==="retry")throw Error();
      return Response.json(release);
    }));
    updater.start({idle:()=>{idleChecks++;return false;}},{});
    return updater;
  });
  await tick();
  assert.equal(idleChecks,1);
  for(const updater of updaters){updater.stop();updater.notices();}
  gate.resolve(Response.json(release));
  await tick();
  await advance(UPDATE_INTERVAL_MS*2);
  assert.equal(probes,3);
  assert.equal(idleChecks,1);
});

test("periodic probing resumes after an exhausted queue; disabled notices never trigger a pull",async t=>{
  const {advance}=probeClock(t);
  let calls=0;
  const get=async()=>{calls++;throw Error("offline");};
  const disabled=new Updater(new ReleaseFeed({...settings,notify:false,auto:false},get));
  disabled.notices();
  disabled.start({},{});
  const updater=new Updater(new ReleaseFeed(settings,get));
  t.after(()=>updater.stop());
  updater.start({},{});
  await tick();
  for(const delay of [30_000,30_000,300_000])await advance(delay);
  await advance(UPDATE_INTERVAL_MS-360_001);
  assert.equal(calls,4);
  await advance(1);
  assert.equal(calls,5);
});

test("all four switch combinations separate network checks, notices, and automatic updates",async t=>{
  assert.equal(settings.auto,true);
  assert.equal(settings.notify,true);
  assert.equal(settings.url,"https://github.com/pernalin9/codex-remote-mcp/releases/latest/download/release-manifest.json");
  for(const value of ["FaLsE","0","NO","off"," Off "]){
    assert.equal(updateSettings({UPDATE_NOTIFY_ENABLED:value}).notify,false);
    assert.equal(updateSettings({AUTO_UPDATE_ENABLED:value}).auto,false);
  }
  assert.equal(updateSettings({AUTO_UPDATE_ENABLED:"disabled"}).auto,true);
  for(const notify of [true,false])for(const auto of [true,false]){
    const options={...settings,auto,notify};
    let requests=0,updates=0;
    const feed=new ReleaseFeed(options,async()=>{requests++;return Response.json(release);});
    const updater=new Updater(feed,async()=>{updates++;return updateResult("DIRTY_WORKTREE","dirty",release);});
    const db=new DatabaseSync(":memory:");
    const jobs=new Jobs(db,async()=>{});
    updater.start(jobs,{});
    await tick();
    updater.stop();
    db.close();
    assert.equal(requests,Number(auto||notify));
    assert.equal(updates,Number(auto));
    assert.deepEqual(updater.notices().map(n=>n.message),notify?[auto?pausedLocal:simple]:[]);
    assert.deepEqual(releaseNotices(options,{...release,schemaVersion:LOCAL_SCHEMA_VERSION + 1}).map(n=>n.message),notify?[sync]:[]);
  }
});

test("automatic updates wait for idle, back off after failure and never apply schema/migration updates",async t=>{
  t.mock.timers.enable({apis:["Date","setInterval","setTimeout"],now:1000});
  let checks=0,runs=0,remote=release;
  const feed=new ReleaseFeed(settings,async()=>{checks++;return Response.json(remote);});
  const updater=new Updater(feed,async()=>{runs++;return updateResult("NOT_GIT_REPO","local",release);});
  const db=new DatabaseSync(":memory:");
  const jobs=new Jobs(db,async()=>{});
  t.after(()=>{updater.stop();db.close();});
  const gate=Promise.withResolvers();
  const mutation=jobs.mutate(new AbortController().signal,()=>gate.promise);
  updater.start(jobs,{});
  await tick();
  assert.equal(runs,0);
  gate.resolve();await mutation;
  t.mock.timers.tick(30000);await tick();
  assert.equal(runs,1);
  assert.equal(updater.notices()[0].message,simple);
  t.mock.timers.tick(UPDATE_INTERVAL_MS-30000);await tick();
  assert.equal(checks,2);
  assert.equal(runs,1);
  for(const [extra,expected] of [[{schemaVersion:LOCAL_SCHEMA_VERSION + 1},sync],[{requiresMigration:true},migrateOnly]]){
    remote={...release,...extra};
    t.mock.timers.tick(UPDATE_INTERVAL_MS);await tick();
    assert.equal(updater.notices()[0].message,expected);
    assert.equal(runs,1);
  }
});

test("manual update drains once and schedules a single restart after response",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const jobs=new Jobs(db,async()=>{});
  const gate=Promise.withResolvers();
  const mutation=jobs.mutate(new AbortController().signal,signal=>new Promise(resolve=>{
    signal.addEventListener("abort",()=>resolve("aborted"));
  }));
  const m={...release,schemaVersion:LOCAL_SCHEMA_VERSION + 1};
  const updater=new Updater(getFeed(m),async(feed,preflight)=>{await preflight();return updateResult("restarting","ok",m);});
  let starts=0,checks=0,respond;
  const ops={preflight:async()=>{checks++;await gate.promise;},launch:()=>{starts++;}};
  const request=force=>updater.request(jobs,ops,force,"manual",run=>{respond=run;});
  assert.equal((await request(false)).status,"busy");
  const first=request(true),duplicate=request(true);
  assert.equal(await mutation,"aborted");
  assert.equal(jobs.idle(),false);
  assert.throws(()=>jobs.assertMutable(),/SERVER_RESTARTING/);
  gate.resolve();
  const result=await first;
  assert.deepEqual(result,await duplicate);
  assert.equal(checks,1);
  assert.equal(result.requires_schema_sync,true);
  assert.equal(starts,0);
  respond();await tick();
  assert.equal(starts,1);
});

function tempRepo(t,lockChanged=false){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"bridge-update-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:3}));
  const source=path.join(home,"source"),cwd=path.join(home,"checkout");
  fs.mkdirSync(source);
  const run=(dir,...args)=>execFileSync("git",["-c","user.name=Test","-c","user.email=test@example.invalid",
    "-c","commit.gpgsign=false",...args],{cwd:dir,encoding:"utf8",windowsHide:true,stdio:"pipe"}).trim();
  const git=(...args)=>run(cwd,...args);
  run(source,"init","-b","main");
  const write=(version,lock)=>{
    fs.writeFileSync(path.join(source,"package.json"),JSON.stringify({version}));
    fs.writeFileSync(path.join(source,"package-lock.json"),JSON.stringify({lock}));
    run(source,"add","package.json","package-lock.json");
    run(source,"commit","-m",version);
  };
  write(LOCAL_VERSION,1);
  run(home,"clone","--no-local",source,cwd);
  const prev=git("rev-parse","HEAD");
  write(release.version,lockChanged?2:1);
  run(source,"tag","-a",release.tag,"-m","test");
  const target=run(source,"rev-parse","HEAD");
  const calls=[];
  const npm=async args=>{calls.push(args.join(" "));};
  const apply=(preflight=async()=>{},feed=getFeed(),automatic=false,runner=npm)=>
    installRelease(feed,preflight,automatic,cwd,runner);
  return {home,cwd,git,prev,target,calls,apply,npm};
}

test("updater refuses non-repositories, dirty files, detached HEAD and divergent history",async t=>{
  const {home,cwd,git,prev,calls,apply}=tempRepo(t);
  const never=new ReleaseFeed(settings,async()=>{throw Error("unexpected request");});
  assert.equal((await installRelease(never,async()=>{},false,home)).status,"NOT_GIT_REPO");
  fs.writeFileSync(path.join(cwd,"untracked"),"keep");
  assert.equal((await apply(undefined,never)).status,"DIRTY_WORKTREE");
  assert.equal(fs.readFileSync(path.join(cwd,"untracked"),"utf8"),"keep");
  fs.unlinkSync(path.join(cwd,"untracked"));
  git("checkout","--detach",prev);
  assert.equal((await apply()).status,"DETACHED_HEAD");
  git("checkout","main");
  git("commit","--allow-empty","-m","local work");
  const local=git("rev-parse","HEAD");
  assert.equal((await apply()).status,"NON_FAST_FORWARD");
  assert.equal(git("rev-parse","HEAD"),local);
  assert.deepEqual(calls,[]);
});

test("updater rechecks eligibility and fast-forwards without installing when lock hash is unchanged",async t=>{
  const {git,prev,target,calls,apply}=tempRepo(t);
  assert.equal((await apply(undefined,getFeed(JSON.parse(read("release-manifest.json"))))).status,"up_to_date");
  const feed=getFeed({...release,schemaVersion:LOCAL_SCHEMA_VERSION + 1});
  assert.equal((await apply(undefined,feed,true)).status,"confirmation_required");
  assert.equal(git("rev-parse","HEAD"),prev);
  const result=await apply(async()=>{calls.push("preflight");},feed);
  assert.equal(result.status,"restarting");
  assert.equal(result.from_version,LOCAL_VERSION);
  assert.equal(result.to_version,release.version);
  assert.equal(result.requires_schema_sync,true);
  assert.equal(git("rev-parse","HEAD"),target);
  assert.equal(git("branch","--show-current"),"main");
  assert.equal(git("status","--porcelain"),"");
  assert.deepEqual(calls,["run build","preflight"]);
});

for(const stage of ["install","build","preflight"]){
  test("updater restores commit, dependencies and old build after failed "+stage,async t=>{
    const {git,prev,calls,apply,npm}=tempRepo(t,true);
    let failed=false;
    const fail=()=>{failed=true;throw Error("fixture failure");};
    const result=await apply(async()=>{if(stage==="preflight")fail();},getFeed(),false,async args=>{
      await npm(args);
      if(!failed && args.includes(stage))fail();
    });
    assert.equal(result.status,stage.toUpperCase()+"_FAILED");
    assert.equal(result.requires_schema_sync,false);
    assert.equal(git("rev-parse","HEAD"),prev);
    assert.equal(git("status","--porcelain"),"");
    const install="install --no-audit --no-fund";
    assert.deepEqual(calls,[install,...stage==="install"?[]:["run build"],install,"run build"]);
  });
}

test("codex_start reports effective profiles and cached notices without waiting for a missing manifest",async t=>{
  const {fixture,projectRoot}=await profileFixture(t);
  const original=process.cwd();
  fs.writeFileSync(path.join(projectRoot,"app-server"),`
    import {createInterface} from "node:readline";
    createInterface({input:process.stdin}).on("line",line=>{
      const {id,method}=JSON.parse(line);
      if(id===undefined)return;
      const result=method==="model/list"?{data:[${JSON.stringify(model("account-default",{isDefault:true}))}]}:
        method==="thread/list"?{data:[]}:method==="account/read"?{account:null}:{};
      console.log(JSON.stringify({id,result}));
    });`);
  const {createStart}=await fixture("start");
  const gate=Promise.withResolvers();
  let calls=0;
  const updater=new Updater(new ReleaseFeed(settings,async()=>{calls++;return gate.promise;}));
  t.after(()=>updater.stop());
  const start=createStart(process.execPath,updater.notices);
  process.chdir(projectRoot);
  try{
    const before=await start({});
    assert.ok(!("notices" in before));
    assert.equal(calls,1);
    gate.resolve(Response.json({...release,requiresMigration:true}));
    await tick();
    const result=await start({});
    assert.equal(calls,1);
    assert.deepEqual(result.warnings,[]);
    assert.deepEqual(result.notices,[{code:"UPDATE_REQUIRES_CONFIRMATION",message:migrateOnly}]);
    const localResult=await start({mode:"local"});
    assert.deepEqual(localResult.notices,[{code:"UPDATE_REQUIRES_CONFIRMATION",message:localMigrateOnly}]);
    assert.deepEqual(Object.keys(result.profiles),Object.keys(defaults));
    for(const value of Object.values(result.profiles)){
      assert.deepEqual(value,{model:"account-default",reasoningEffort:"medium"});
    }
  }finally{process.chdir(original);}
});

test("missing tags and failed fetch restore the old build without installing dependencies",async t=>{
  const {git,prev,calls,apply}=tempRepo(t);
  const missing=getFeed({...release,tag:"v0.9.0",version:"0.9.0"});
  assert.equal((await apply(undefined,missing)).status,"INVALID_RELEASE_TAG");
  git("remote","remove","origin");
  assert.equal((await apply()).status,"FETCH_FAILED");
  assert.equal(git("rev-parse","HEAD"),prev);
  assert.deepEqual(calls,[]);
});

test("post-merge failure skips hard rollback if user modified files during build",async t=>{
  const {cwd,git,target,apply}=tempRepo(t);
  const file=path.join(cwd,"package.json");
  const feed=getFeed({...release,schemaVersion:LOCAL_SCHEMA_VERSION + 1});
  const result=await apply(undefined,feed,false,async args=>{
    if(args.includes("build")){
      fs.writeFileSync(file,"user concurrent edit");
      throw Error("build failed");
    }
  });
  assert.equal(result.status,"ROLLBACK_SKIPPED");
  assert.equal(result.requires_schema_sync,false);
  assert.equal(git("rev-parse","HEAD"),target);
  assert.equal(fs.readFileSync(file,"utf8"),"user concurrent edit");
});

test("an edit made during manifest download is retained and stops the update",async t=>{
  const {cwd,git,prev,calls,apply}=tempRepo(t);
  const file=path.join(cwd,"package.json");
  const feed=new ReleaseFeed(settings,async()=>{
    fs.writeFileSync(file,"local unsaved work");
    return Response.json(release);
  });
  assert.equal((await apply(undefined,feed)).status,"DIRTY_WORKTREE");
  assert.equal(git("rev-parse","HEAD"),prev);
  assert.equal(fs.readFileSync(file,"utf8"),"local unsaved work");
  assert.deepEqual(calls,[]);
});
