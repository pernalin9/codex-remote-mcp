import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { configuredBridge } from "./config-fixture.mjs";

const execFileAsync = promisify(execFile);

const issuer = "https://codex-v06.example";

async function startServer(app, t) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return "http://127.0.0.1:" + server.address().port;
}

async function postJson(url, body, headers = {}) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

async function oauthToken(origin, issueCode, redirectUri = "http://127.0.0.1:43210/callback", full = true) {
  const reg = await postJson(origin + "/oauth/register", { redirect_uris: [redirectUri], token_endpoint_auth_method: "none" });
  assert.equal(reg.status, 201);
  const c = await reg.json();
  const challenge = randomBytes(32).toString("base64url");
  const params = new URLSearchParams({
    client_id: c.client_id, redirect_uri: redirectUri, response_type: "code",
    resource: issuer + "/mcp/v1", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(challenge).digest("base64url")
  });
  const page = await fetch(origin + "/oauth/authorize?" + params);
  assert.equal(page.status, 200);
  const html = await page.text();
  const nonce = /name="nonce" value="([^"]+)"/.exec(html)[1];
  const request_id = /name="request_id" value="([^"]+)"/.exec(html)[1];
  const cookie = page.headers.get("set-cookie").split(";")[0];
  const approval_code = issueCode(request_id);
  const approved = await postJson(origin + "/oauth/authorize", { nonce, request_id, approval_code }, { cookie });
  assert.equal(approved.status, 200);
  const redir = /<a href="([^"]+)"/.exec(await approved.text())[1].replaceAll("&amp;", "&");
  const code = new URL(redir).searchParams.get("code");
  const tok = await postJson(origin + "/oauth/token", {
    grant_type: "authorization_code", client_id: c.client_id, code, code_verifier: challenge,
    redirect_uri: redirectUri, resource: issuer + "/mcp/v1"
  });
  assert.equal(tok.status, 200);
  const data = await tok.json();
  return data.access_token;
}

async function rpcCall(origin, token, method, params) {
  const res = await postJson(origin + "/mcp/v1", { jsonrpc: "2.0", id: 1, method, params }, {
    accept: "application/json, text/event-stream",
    authorization: "Bearer " + token,
    "mcp-protocol-version": "2025-11-25"
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.error, undefined);
  return payload.result;
}

test("mode-sliced workflow rules preserve unmarked text and slice chat/task/local cleanly", async t => {
  const fixture=configuredBridge(t);
  const {projectRoot}=await fixture("runtime");
  const config=path.join(projectRoot,"config");
  fs.copyFileSync(new URL("../config/gemini-instructions.md",import.meta.url),path.join(config,"gemini-instructions.md"));
  fs.copyFileSync(new URL("../config/user-instructions.example.md",import.meta.url),path.join(config,"user-instructions.md"));
  const { sliceByMode, readWorkflowRules } = await fixture("config");
  assert.equal(sliceByMode("plain\r\ntext", "local"), "plain\r\ntext");
  const crlfSliced = sliceByMode("A\r\n<!-- @mode: chat -->\r\nCHAT\r\n<!-- @mode: end -->\r\n\r\n<!-- @mode: task -->\r\nTASK\r\n<!-- @mode: end -->\r\n\r\nB\r\n", "local");
  assert.doesNotMatch(crlfSliced, /\n{3,}|\r/);
  assert.ok(!readWorkflowRules("local").text.includes("本文件为个人自定义协作规则"));
  assert.ok(!readWorkflowRules("local").text.includes("[Developer Mode] - [Sync schema]"));
  const sample = "CORE\n<!-- @mode: chat -->\nCHAT_ONLY\n<!-- @mode: end -->\n<!-- @mode: task,local -->\nTASK_LOCAL\n<!-- @mode: end -->";
  assert.ok(sliceByMode(sample, "chat").includes("CHAT_ONLY"));
  assert.ok(!sliceByMode(sample, "chat").includes("TASK_LOCAL"));
  assert.ok(sliceByMode(sample, "task").includes("TASK_LOCAL"));
  assert.ok(!sliceByMode(sample, "local").includes("CHAT_ONLY"));

  for (const mode of ["chat", "task", "local"]) {
    const { text } = readWorkflowRules(mode);
    assert.ok(text.includes("项目正在跑任务 A，可能存在冲突风险，要并发执行吗？"));
    assert.ok(text.includes("[本回答已经与codex合作review]"), mode + " keeps review badge");
    assert.ok(text.includes("同会话不重复"));
    assert.ok(text.includes('codex_restart_server(scope="update")'));
    assert.ok(text.includes('codex_thread(action="fork"'));
    assert.ok(text.includes("codex_get_result(thread_id=...)"));
    assert.equal(text.includes("单文件阅读与行内搜索用 `repo_read_file`"),mode!=="local");
    assert.ok(text.includes("codex_get_project(repo, thread_id)"));
    assert.ok(text.includes('codex_get_project(query="关键词")'));
    assert.doesNotMatch(text,/codex_start\((?:repo, thread_id|query=)/);
    assert.doesNotMatch(text,/codex_(?:list_jobs|rename_thread|fork)\b/);
    assert.ok([...text].length <= 10000);
  }
  assert.ok(readWorkflowRules("chat").text.includes("Chat 模式"));
  assert.ok(readWorkflowRules("task").text.includes("Task 模式"));
  assert.ok(readWorkflowRules("local").text.includes("Local Harness 模式"));
  assert.ok(readWorkflowRules("local").text.includes("后台等待与自动唤醒"));
  assert.ok(readWorkflowRules("local").text.includes("runtime.ctl_script"));
  assert.ok(!readWorkflowRules("local").text.includes("只简报状态与 `job_id`"));
  for (const remoteMode of ["chat", "task"]) {
    assert.ok(readWorkflowRules(remoteMode).text.includes("只简报状态与 `job_id`"));
    assert.ok(!readWorkflowRules(remoteMode).text.includes("runtime.ctl_script"));
  }
});

test("redactLogPath strips view IDs, file indices, and upload tokens", async () => {
  const { redactLogPath } = await import("../dist/mcp.js");
  assert.equal(redactLogPath("/v/AbCdEf123456"), "/v/:id");
  assert.equal(redactLogPath("/f/AbCdEf123456/0"), "/f/:id/:idx");
  assert.equal(redactLogPath("/z/AbCdEf123456"), "/z/:id");
  assert.equal(redactLogPath("/u/secret_token_xyz"), "/u/:token");
  assert.equal(redactLogPath("/mcp/v1"), "/mcp/v1");
});

test("OAuth accepts RFC 8252 loopback redirect URIs and rejects arbitrary origins", async t => {
  const fixture = configuredBridge(t);
  const [{ createApp }, { createStart, createGetProject }, { threadManagement }] = await Promise.all([
    fixture("mcp"), fixture("start"), fixture("thread-management")
  ]);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const app = createApp(db, issuer, async () => ({ thread_id: "t1", final_response: "ok\n[[PREVIEW_FILE: notes.txt | should skip]]", truncated: false }),
    createStart(process.execPath), createGetProject(process.execPath), threadManagement(process.execPath));
  const origin = await startServer(app, t);

  assert.equal((await postJson(origin + "/oauth/register", { redirect_uris: ["https://evil.example/cb"] })).status, 400);
  assert.equal((await postJson(origin + "/oauth/register", { redirect_uris: ["http://127.0.0.1:8080/a/../b"] })).status, 400);

  const token = await oauthToken(origin, app.locals.issueApprovalCode, "http://127.0.0.1:43210/callback");
  const start = await rpcCall(origin, token, "tools/call", { name: "codex_start", arguments: { repo: "pic", mode: "local" } });
  assert.equal(start.structuredContent.mode, "local");
  assert.equal(start.structuredContent.runtime.ctl_script, undefined);

  // Per-request cookie isolation & 5-minute approval code copy
  const reg2 = await (await postJson(origin + "/oauth/register", { redirect_uris: ["http://localhost:8080/cb"], token_endpoint_auth_method: "none" })).json();
  const q = new URLSearchParams({ client_id: reg2.client_id, redirect_uri: "http://localhost:8080/cb", response_type: "code", code_challenge_method: "S256", code_challenge: "a".repeat(43) });
  const p1 = await fetch(origin + "/oauth/authorize?" + q);
  const p2 = await fetch(origin + "/oauth/authorize?" + q);
  const c1 = p1.headers.get("set-cookie").split("=")[0];
  const c2 = p2.headers.get("set-cookie").split("=")[0];
  assert.notEqual(c1, c2);
  assert.ok((await p1.text()).includes("授权码最长有效 5 分钟"));
});

test("ATTACH_FILE and PREVIEW_FILE prefer exact paths, infer one project and reject ambiguity",async t=>{
  const fixture=configuredBridge(t);
  const {createApp}=await fixture("mcp");
  const {resolveProjectPath}=await fixture("projects");
  const root=await resolveProjectPath("pic");
  const put=dir=>{
    fs.mkdirSync(path.join(root,dir,"src"),{recursive:true});
    fs.writeFileSync(path.join(root,dir,"src","sample.txt"),dir||"direct");
  };
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const app=createApp(db,issuer,async()=>({thread_id:"test",truncated:false,
    final_response:"[[ATTACH_FILE: src/sample.txt:1-1]]\n[[PREVIEW_FILE: src/sample.txt | sample]]"}),async()=>({}),async()=>({}),{});
  const check=async expected=>{
    const job=await app.locals.jobs.submit("review",{repo:"pic",prompt:"test"});
    const item=job.attached_files[0];
    if(!expected){
      assert.equal(item.skipped_reason,"not_found");
      assert.equal(job.shared_preview,undefined);
      assert.equal(job.skipped_previews[0].skipped_reason,"not_found");
    }else{
      assert.equal(item.path,expected);
      assert.equal(job.shared_preview.items[0].path,expected);
      assert.equal(job.shared_preview.items[0].caption,"sample");
    }
  };
  for(const dir of [".git","node_modules","Generated","dist","too/deep"])put(dir);
  const outside=path.join(path.dirname(root),"outside");
  fs.mkdirSync(path.join(outside,"src"),{recursive:true});
  fs.writeFileSync(path.join(outside,"src","sample.txt"),"outside");
  fs.symlinkSync(outside,path.join(root,"escape"),"junction");
  await check();
  put("one");
  await check("one/src/sample.txt");
  put("two");
  await check();
  put("");
  await check("src/sample.txt");
});

test("repo_preview, /v/:id, /f/:id/:idx Range/HEAD/ETag, missing-file degradation, and upload loop", async t => {
  const fixture = configuredBridge(t);
  const [{ createApp }, { createStart, createGetProject }, { threadManagement }, { resolveProjectPath }] = await Promise.all([
    fixture("mcp"), fixture("start"), fixture("thread-management"), fixture("projects")
  ]);
  const root = await resolveProjectPath("pic");
  const imgBytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("0123456789abcdef")]);
  fs.writeFileSync(path.join(root, "source.png"), imgBytes);
  fs.linkSync(path.join(root, "source.png"), path.join(root, "chart.png"));
  fs.writeFileSync(path.join(root, "notes.txt"), "hello world 0123456789");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1");

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const app = createApp(db, issuer, async () => ({ thread_id: "t1", final_response: "done\n[[PREVIEW_FILE: chart.png | 自动挂载图注]]", truncated: false }),
    createStart(process.execPath), createGetProject(process.execPath), threadManagement(process.execPath));
  const origin = await startServer(app, t);
  const token = await oauthToken(origin, app.locals.issueApprovalCode);

  // Sensitive file rejected
  const blocked = await rpcCall(origin, token, "tools/call", { name: "repo_preview", arguments: { repo: "pic", items: [{ path: ".env" }] } });
  assert.equal(blocked.isError, true);

  // Create persistent 2-item preview
  const created = await rpcCall(origin, token, "tools/call", {
    name: "repo_preview",
    arguments: { repo: "pic", title: "测试视图", items: [{ path: "chart.png", caption: "图1说明" }, { path: "notes.txt", caption: "文本说明" }] }
  });
  const view = JSON.parse(created.content[0].text);
  assert.match(view.view_id, /^[0-9A-Za-z]{12}$/);
  assert.ok(view.canvas_html.includes(view.view_url));
  assert.equal(view.items.length, 2);

  // Fetch /v/:id HTML & security/cache headers
  const pageRes = await fetch(origin + "/v/" + view.view_id);
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get("referrer-policy"), "no-referrer");
  assert.equal(pageRes.headers.get("cache-control"), "private, no-store");
  assert.ok(pageRes.headers.get("content-security-policy").includes("frame-ancestors *"));
  const pageHtml = await pageRes.text();
  assert.ok(pageHtml.includes("图1说明"));

  // Versioned static viewer assets: exact 16-char hash -> immutable; anything else -> private, no-cache
  const cssVer = /\/assets\/viewer\.css\?v=([0-9a-f]{16})/.exec(pageHtml)?.[1];
  const jsVer = /\/assets\/viewer\.js\?v=([0-9a-f]{16})/.exec(pageHtml)?.[1];
  assert.ok(cssVer, "expected 16-char viewer.css version hash");
  assert.ok(jsVer, "expected 16-char viewer.js version hash");
  for (const [assetName, ver] of [["viewer.css", cssVer], ["viewer.js", jsVer]]) {
    const immRes = await fetch(`${origin}/assets/${assetName}?v=${ver}`);
    assert.equal(immRes.status, 200);
    assert.equal(immRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(immRes.headers.get("etag"), `"${ver}"`);
    const body = Buffer.from(await immRes.arrayBuffer());
    assert.equal(createHash("sha256").update(body).digest("hex").slice(0, 16), ver);

    const headRes = await fetch(`${origin}/assets/${assetName}?v=${ver}`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(headRes.headers.get("etag"), `"${ver}"`);
    assert.equal((await headRes.text()).length, 0);

    const rawGet = (urlPath, headers = {}) => new Promise((resolve, reject) => {
      const req = httpRequest(origin + urlPath, { method: "GET", headers }, res => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });

    const imm304 = await rawGet(`/assets/${assetName}?v=${ver}`, { "if-none-match": `"${ver}"` });
    assert.equal(imm304.status, 304);
    assert.equal(imm304.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(imm304.headers["etag"], `"${ver}"`);

    for (const q of ["", "?v=", "?v=0", "?v=null", "?v=0000000000000000", `?v=${ver}&v=${ver}`, `?v=${ver}&x=1`]) {
      const ncRes = await fetch(`${origin}/assets/${assetName}${q}`);
      assert.equal(ncRes.status, 200);
      assert.equal(ncRes.headers.get("cache-control"), "private, no-cache");
      assert.equal(ncRes.headers.get("etag"), `"${ver}"`);
    }

    const nc304 = await rawGet(`/assets/${assetName}`, { "if-none-match": `"${ver}"` });
    assert.equal(nc304.status, 304);
    assert.equal(nc304.headers["cache-control"], "private, no-cache");
    assert.equal(nc304.headers["etag"], `"${ver}"`);
  }

  // Fetch /f/:id/:idx full, HEAD, ETag 304, Range 206, 416, download=1
  const fullRes = await fetch(origin + "/f/" + view.view_id + "/1");
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get("cache-control"), "private, max-age=0, must-revalidate, no-transform");
  assert.equal(await fullRes.text(), "hello world 0123456789");
  assert.ok(fullRes.headers.get("content-security-policy").includes("sandbox"));
  const etag = fullRes.headers.get("etag");
  assert.equal((await fetch(origin + "/f/" + view.view_id + "/1", { method: "HEAD" })).status, 200);
  const f304 = await fetch(origin + "/f/" + view.view_id + "/1", { headers: { "if-none-match": etag } });
  assert.equal(f304.status, 304);
  assert.equal(f304.headers.get("cache-control"), "private, max-age=0, must-revalidate, no-transform");

  const r1 = await fetch(origin + "/f/" + view.view_id + "/1", { headers: { range: "bytes=0-4" } });
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get("cache-control"), "private, max-age=0, must-revalidate, no-transform");
  assert.equal(await r1.text(), "hello");
  const r2 = await fetch(origin + "/f/" + view.view_id + "/1", { headers: { range: "bytes=-5" } });
  assert.equal(r2.status, 206);
  assert.equal(await r2.text(), "56789");
  const rBad = await fetch(origin + "/f/" + view.view_id + "/1", { headers: { range: "bytes=999-1000" } });
  assert.equal(rBad.status, 416);
  assert.equal(rBad.headers.get("cache-control"), "private, max-age=0, must-revalidate, no-transform");

  const dl = await fetch(origin + "/f/" + view.view_id + "/0?download=1");
  assert.ok(dl.headers.get("content-disposition").startsWith("attachment;"));

  // Batch ZIP download (/z/:id) returns valid STORE ZIP containing both files
  const zipRes = await fetch(origin + "/z/" + view.view_id);
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers.get("cache-control"), "private, no-store");
  assert.equal(zipRes.headers.get("content-type"), "application/zip");
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
  assert.ok(zipBuf.includes(Buffer.from("chart.png")));
  assert.ok(zipBuf.includes(Buffer.from("notes.txt")));
  assert.ok(zipBuf.includes(Buffer.from("hello world 0123456789")));

  // PDF.js static asset check
  const pdfJs = await fetch(origin + "/assets/pdfjs/build/pdf.min.mjs");
  assert.equal(pdfJs.status, 200);
  assert.ok(pdfJs.headers.get("cache-control").includes("max-age=31536000"));
  assert.ok(pdfJs.headers.get("cache-control").includes("immutable"));

  // Delete one file on disk -> /v/:id still 200 with exists:false & preserved caption, /f returns 404
  fs.unlinkSync(path.join(root, "notes.txt"));
  const degraded = await (await fetch(origin + "/v/" + view.view_id)).text();
  const dataJson = JSON.parse(/<script type="application\/json" id="view-data">([^<]+)<\/script>/.exec(degraded)[1]);
  assert.equal(dataJson.items[0].exists, true);
  assert.equal(dataJson.items[1].exists, false);
  assert.equal(dataJson.items[1].caption, "文本说明");
  const missingFile = await fetch(origin + "/f/" + view.view_id + "/1");
  assert.equal(missingFile.status, 404);
  assert.equal(missingFile.headers.get("cache-control"), "private, no-store");

  // [[PREVIEW_FILE]] auto-attached in codex_review result
  const rev = await rpcCall(origin, token, "tools/call", { name: "codex_review", arguments: { repo: "pic", prompt: "go" } });
  const revOut = JSON.parse(rev.content[0].text);
  assert.ok(revOut.shared_preview?.view_id);
  assert.equal(revOut.shared_preview.items[0].caption, "自动挂载图注");

  // Upload: default inbox PUT + one-time consumption + explicit overwrite=false + executable blocked + multipart POST
  const blockedExt = await rpcCall(origin, token, "tools/call", { name: "repo_upload_url", arguments: { repo: "pic", filename: "bad.ps1" } });
  assert.equal(blockedExt.isError, true);

  const up1 = JSON.parse((await rpcCall(origin, token, "tools/call", { name: "repo_upload_url", arguments: { repo: "pic", filename: "report.pdf", max_bytes: 32 } })).content[0].text);
  const upPath = new URL(up1.upload_url).pathname;
  const conflictTicket = JSON.parse((await rpcCall(origin, token, "tools/call", { name: "repo_upload_url", arguments: { repo: "pic", filename: "conflict.txt" } })).content[0].text);
  db.prepare("INSERT INTO jobs(id,root,mode,status,started,result,parallel) VALUES('parallel',?,'execute','running',?,'{}',1)").run(root,Date.now());
  const busyUpload = await fetch(origin + new URL(conflictTicket.upload_url).pathname, { method: "PUT", body: "blocked" });
  assert.equal(busyUpload.status,409);
  const busy = await busyUpload.json();
  assert.equal(busy.error,"REPO_BUSY");
  assert.equal(busy.running_writers[0].job_id,"parallel");
  db.exec("UPDATE jobs SET status='completed' WHERE id='parallel'");
  const putRes = await fetch(origin + upPath, { method: "PUT", body: Buffer.from("%PDF-1.7-ok") });
  assert.equal(putRes.status, 200);
  const putData = await putRes.json();
  assert.equal(putData.saved_path, ".ai-handoff/uploads/report.pdf");
  assert.equal(fs.readFileSync(path.join(root, ".ai-handoff", "uploads", "report.pdf"), "utf8"), "%PDF-1.7-ok");
  // One-time ticket consumed
  assert.equal((await fetch(origin + upPath, { method: "PUT", body: "again" })).status, 404);

  // Explicit path defaults to overwrite=false
  const conflict = await rpcCall(origin, token, "tools/call", { name: "repo_upload_url", arguments: { repo: "pic", target_path: "chart.png" } });
  assert.equal(conflict.isError, true);

  // Multipart POST fallback
  const up2 = JSON.parse((await rpcCall(origin, token, "tools/call", { name: "repo_upload_url", arguments: { repo: "pic", target_path: "out/data.csv" } })).content[0].text);
  const boundary = "----TestBoundary123";
  const mpBody = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.csv"\r\nContent-Type: text/csv\r\n\r\na,b\n1,2\r\n--${boundary}--\r\n`;
  const mpRes = await fetch(origin + new URL(up2.upload_url).pathname, {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=" + boundary },
    body: mpBody
  });
  assert.equal(mpRes.status, 200);
  assert.equal(fs.readFileSync(path.join(root, "out", "data.csv"), "utf8"), "a,b\n1,2");

  // clearMediaViews invalidates view
  assert.ok(app.locals.clearMediaViews() >= 2);
  assert.equal((await fetch(origin + "/v/" + view.view_id)).status, 404);
});

test("private pipe /mcp/local exposes trimmed 8-tool local set and is unreachable on TCP HTTP", async t => {
  const fixture = configuredBridge(t);
  const [{ createApp }, { createStart, createGetProject }, { threadManagement }, { publishInstance, readInstance, controlAddress }] = await Promise.all([
    fixture("mcp"), fixture("start"), fixture("thread-management"), fixture("instance")
  ]);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const app = createApp(db, issuer, async () => ({ thread_id: "t1", final_response: "ok\n[[PREVIEW_FILE: notes.txt | should skip]]", truncated: false }),
    createStart(process.execPath), createGetProject(process.execPath), threadManagement(process.execPath));
  const origin = await startServer(app, t);

  // Public TCP Express does NOT expose /mcp/local
  assert.equal((await postJson(origin + "/mcp/local", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).status, 404);

  const dataDir = fs.mkdtempSync(path.join(path.dirname(new URL("./v06.test.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "pipe-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const unpublish = await publishInstance(dataDir, 19999, app.locals.issueApprovalCode, () => {}, {
    clearViews: app.locals.clearMediaViews,
    handleLocalMcp: app.locals.handleLocalMcp
  });
  t.after(unpublish);

  const inst = readInstance(dataDir);
  const pipeRpc = (body) => new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath: controlAddress(dataDir, inst.token),
      path: "/mcp/local",
      method: "POST",
      headers: {
        authorization: inst.token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25"
      }
    }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", c => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });

  const listed = await pipeRpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.equal(listed.status, 200);
  const names = listed.body.result.tools.map(x => x.name).sort();
  assert.deepEqual(names,["codex_cancel_task","codex_execute","codex_get_project","codex_get_result","codex_restart_server","codex_review","codex_start","codex_thread"]);
  assert.ok(JSON.stringify(listed.body.result.tools).length<10375);
  assert.ok(!names.some(n => n.startsWith("repo_")));
  const ann = name => listed.body.result.tools.find(t => t.name === name).annotations;
  for (const name of ["codex_execute", "codex_cancel_task", "codex_restart_server", "codex_thread"]) {
    assert.equal(ann(name).readOnlyHint, false, name);
  }
  for (const name of ["codex_start", "codex_get_project", "codex_get_result", "codex_review"]) {
    assert.equal(ann(name).readOnlyHint, true, name);
  }

  const started = await pipeRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "codex_start", arguments: { repo: "pic" } } });
  assert.equal(started.body.result.structuredContent.mode, "local");
  assert.ok(started.body.result.structuredContent.runtime.ctl_script.endsWith(path.join("dist", "cli-ctl.js")));
  const project = await pipeRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "codex_get_project", arguments: { repo: "pic" } } });
  assert.equal(JSON.parse(project.body.result.content[0].text).name, "Picsort");
  const localReview = await pipeRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "codex_review", arguments: { repo: "pic", prompt: "local check" } } });
  const localOut = JSON.parse(localReview.body.result.content[0].text);
  assert.equal(localOut.shared_preview, undefined);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM media_views").get().n, 0);
});

test("private control /jobs/:id/wait and cli-ctl wait block until completion, handle timeout and errors", async t => {
  const fixture = configuredBridge(t);
  const [{ createApp }, { createStart, createGetProject }, { threadManagement }, { publishInstance, readInstance, controlAddress, waitInstanceJob }, { lockDataDirectory }] = await Promise.all([
    fixture("mcp"), fixture("start"), fixture("thread-management"), fixture("instance"), fixture("runtime")
  ]);
  const db = new DatabaseSync(":memory:");
  let gate = Promise.withResolvers();
  const app = createApp(db, issuer, async (input) => {
    input.activity?.("commandExecution", "turn-1", { note: "working..." });
    await gate.promise;
    return { thread_id: "t1", turn_id: "turn-1", model_used: "gpt-test", final_response: "final answer body", truncated: false };
  }, createStart(process.execPath), createGetProject(process.execPath), threadManagement(process.execPath));
  const origin = await startServer(app, t);

  const dataDir = fs.mkdtempSync(path.join(path.dirname(new URL("./v06.test.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "wait-"));
  const releaseLock = lockDataDirectory(dataDir);
  const unpublish = await publishInstance(dataDir, 19998, app.locals.issueApprovalCode, () => {}, {
    clearViews: app.locals.clearMediaViews,
    handleLocalMcp: app.locals.handleLocalMcp,
    waitJob: (id, timeoutMs, signal) => app.locals.jobs.wait(id, timeoutMs, signal)
  });
  t.after(async () => {
    gate.resolve();
    await unpublish();
    await app.locals.jobs.shutdown();
    releaseLock();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const submitted = await app.locals.jobs.submit("review", { repo: "pic", prompt: "slow check", wait_seconds: 0 });
  assert.equal(submitted.status, "running");
  const jobId = submitted.job_id;

  // Public TCP HTTP must not expose /jobs/:id/wait
  assert.equal((await fetch(origin + `/jobs/${jobId}/wait`)).status, 404);

  const inst = readInstance(dataDir);

  // Unknown job -> 404 UNKNOWN_JOB
  await assert.rejects(
    () => waitInstanceJob(dataDir, inst, "00000000-0000-4000-8000-000000000000", 5),
    /UNKNOWN_JOB/
  );

  // Invalid timeout -> 400
  const badTimeout = await new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath: controlAddress(dataDir, inst.token),
      path: `/jobs/${jobId}/wait?timeout=0`,
      method: "GET",
      headers: { authorization: inst.token }
    }, res => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(badTimeout, 400);

  // Timeout while still running returns status="running", timed_out=true
  const timedOutRaw = await waitInstanceJob(dataDir, inst, jobId, 1);
  const timedOut = JSON.parse(timedOutRaw);
  assert.equal(timedOut.job_id, jobId);
  assert.equal(timedOut.status, "running");
  assert.equal(timedOut.timed_out, true);
  assert.equal(timedOut.latest_note, "working...");

  // End-to-end real CLI `node dist/cli-ctl.js wait <job_id>` wakes up as soon as job finishes
  const ctlScript = path.resolve(path.dirname(new URL("./v06.test.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "dist", "cli-ctl.js");
  const cliPromise = execFileAsync(process.execPath, [ctlScript, "wait", jobId, "--timeout", "30"], {
    env: { ...process.env, CODEX_BRIDGE_DATA_DIR: dataDir },
    windowsHide: true
  });
  setTimeout(() => gate.resolve(), 120);
  const { stdout } = await cliPromise;
  const completed = JSON.parse(stdout.trim());
  assert.equal(completed.job_id, jobId);
  assert.equal(completed.status, "completed");
  assert.equal(completed.timed_out, false);
  assert.equal(completed.response_chars, "final answer body".length);
  assert.equal(completed.final_response, undefined);

  // Already-completed job returns immediately
  const immediate = JSON.parse(await waitInstanceJob(dataDir, inst, jobId, 30));
  assert.equal(immediate.status, "completed");
  assert.equal(immediate.timed_out, false);

  // Invalid UUID argument fails with non-zero exit code
  await assert.rejects(() => execFileAsync(process.execPath, [ctlScript, "wait", "not-a-uuid"], {
    env: { ...process.env, CODEX_BRIDGE_DATA_DIR: dataDir },
    windowsHide: true
  }));
});
