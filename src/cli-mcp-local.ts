import { request } from "node:http";
import { createInterface } from "node:readline";
import { controlAddress, type Instance, verifiedInstance } from "./instance.js";
import { dataDirectory, loadBridgeEnv } from "./runtime.js";

loadBridgeEnv();
const data = dataDirectory();
let cached: Instance | undefined;

async function resolveInstance(refresh = false): Promise<Instance | undefined> {
  if (!refresh && cached) return cached;
  const active = await verifiedInstance(data);
  cached = active?.state === "ready" ? active.entry : undefined;
  return cached;
}

function sendOverPipe(instance: Instance, payload: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: controlAddress(data, instance.token),
      path: "/mcp/local",
      method: "POST",
      headers: {
        authorization: instance.token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25"
      },
      signal: AbortSignal.timeout(120_000)
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

async function forward(line: string): Promise<string | undefined> {
  let msgId: unknown = undefined;
  try {
    const parsed = JSON.parse(line) as { id?: unknown };
    msgId = parsed.id;
  } catch {
    return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const instance = await resolveInstance(attempt > 0);
    if (!instance) {
      if (msgId === undefined) return undefined;
      return JSON.stringify({
        jsonrpc: "2.0",
        id: msgId,
        error: { code: -32001, message: "BRIDGE_NOT_RUNNING: Start the local bridge with npm run ctl -- start" }
      });
    }
    try {
      const res = await sendOverPipe(instance, line);
      if (res.status === 403 && attempt === 0) { cached = undefined; continue; }
      if (res.status === 202 || !res.body.trim()) return undefined;
      return res.body.trim();
    } catch {
      cached = undefined;
      if (attempt === 1) {
        if (msgId === undefined) return undefined;
        return JSON.stringify({
          jsonrpc: "2.0",
          id: msgId,
          error: { code: -32002, message: "BRIDGE_UNREACHABLE: Local bridge did not respond." }
        });
      }
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void forward(trimmed).then(reply => {
    if (reply) process.stdout.write(reply + "\n");
  });
});
