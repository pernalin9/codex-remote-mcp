import {archiveLegacyFullProfiles} from "./config.js";
import {Updater} from "./updater.js";
import { mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "./mcp.js";
import { createReviewer } from "./app-server-client.js";
import { createStart, createGetProject } from "./start.js";
import { threadManagement } from "./thread-management.js";
import { bridgePort, codexExecutable, dataDirectory, loadBridgeEnv, lockDataDirectory, publicOrigin } from "./runtime.js";
import { publishInstance } from "./instance.js";
import { bridgeRestartOperations, checkPreflight } from "./bridge-restart.js";
import { createLogPrefixer } from "./log-lines.js";

const daemonLogDir = process.env.CODEX_BRIDGE_DAEMON_LOG_DIR;
if (daemonLogDir) {
  delete process.env.CODEX_BRIDGE_DAEMON_LOG_DIR;
  mkdirSync(daemonLogDir, { mode: 0o700, recursive: true });
}
function installLog(stream:NodeJS.WriteStream,name:string){
  const fd=daemonLogDir ? openSync(path.join(daemonLogDir,name),"a",0o600) : undefined;
  const original=stream.write.bind(stream);
  const prefix=createLogPrefixer();
  stream.write = (chunk: string | Uint8Array, encoding?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    const callback = typeof encoding === "function" ? encoding : cb;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : chunk;
    const line=prefix(buf);
    if(fd===undefined)return original(line,callback);
    try { writeSync(fd,line); } catch (e) { callback?.(e as Error); return false; }
    callback?.(null);
    return true;
  };
}
installLog(process.stdout,"service.log");
installLog(process.stderr,"service-error.log");

function fatal(reason:unknown){
  const message=reason instanceof Error ? reason.stack??reason.message : String(reason);
  process.stderr.write(message+"\n",()=>process.exit(1));
}
process.on("uncaughtException",fatal);
process.on("unhandledRejection",fatal);

const preflight=process.argv[2]==="--preflight";
if(preflight && (process.env.PORT!=="0" || !process.env.CODEX_BRIDGE_DATA_DIR ||
  !path.basename(process.env.CODEX_BRIDGE_DATA_DIR).startsWith("codex-bridge-preflight-"))){
  throw new Error("Preflight requires a private temporary instance and PORT=0.");
}
loadBridgeEnv();
if (process.platform === "win32" && process.env.USERNAME?.toUpperCase() === "SYSTEM") {
  throw new Error("Start as the signed-in Windows desktop user.");
}
if (process.platform !== "win32" && process.geteuid?.() === 0) {
  console.warn("Run the bridge under the account that owns the Codex installation and projects.");
}

const data = dataDirectory();
const exe = codexExecutable();
const base = publicOrigin();
const port = bridgePort();
const preflightStop=new AbortController();
if(preflight){
  process.stdin.once("end",()=>preflightStop.abort());
  process.stdin.resume();
  try {await checkPreflight(exe,preflightStop.signal);}
  catch(error){process.stdin.destroy();throw error;}
}
const release = lockDataDirectory(data);
try {
  if(!preflight)archiveLegacyFullProfiles();
  const db = new DatabaseSync(path.join(data,"oauth.sqlite"));
  try {
    const ops=preflight?undefined:bridgeRestartOperations(data);
    const updater=preflight?undefined:new Updater();
    const start=createStart(exe,updater?.notices);
    const app = createApp(db,base,createReviewer(exe),start,createGetProject(exe),threadManagement(exe),
      ops,updater);
    const server = app.listen(port,"127.0.0.1");
    server.keepAliveTimeout = 120_000;
    server.headersTimeout = 125_000;
    server.requestTimeout = 0;
    const stopping=Promise.withResolvers<void>();
    const shutdown=()=>stopping.resolve();
    process.on("SIGTERM",shutdown);
    process.on("SIGINT",shutdown);
    if(preflight){
      preflightStop.signal.addEventListener("abort",shutdown,{once:true});
      if(preflightStop.signal.aborted)shutdown();
    }
    let unpublish:(()=>Promise<void>)|undefined;
    try {
      await once(server,"listening");
      if(!preflight)app.locals.jobs.recover();
      const address=server.address();
      if(!address || typeof address==="string")throw new Error("Missing loopback listener.");
      unpublish=await publishInstance(data,address.port,app.locals.issueApprovalCode,shutdown,{
        clearViews:app.locals.clearMediaViews,
        handleLocalMcp:app.locals.handleLocalMcp,
        waitJob:(id,timeoutMs,signal)=>app.locals.jobs.wait(id,timeoutMs,signal)
      });
      console.info("Listening at 127.0.0.1:"+address.port);
      if(ops)updater?.start(app.locals.jobs,ops);
      await stopping.promise;
    } finally {
      updater?.stop();
      process.off("SIGTERM",shutdown);
      process.off("SIGINT",shutdown);
      if(preflight){
        preflightStop.signal.removeEventListener("abort",shutdown);
        process.stdin.destroy();
      }
      if(server.listening){
        const closed=new Promise<void>(resolve=>server.close(()=>resolve()));
        server.closeAllConnections();
        await closed;
      }
      try {await app.locals.jobs.shutdown();}
      finally {await unpublish?.();}
    }
  } finally { db.close(); }
} finally { release(); }
