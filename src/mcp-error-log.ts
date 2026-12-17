import type { ServerResponse } from "node:http";

type CallMeta = { tool: string; arg_keys: string[] };
type Channel = "remote" | "local";
const MAX_CAPTURE_BYTES = 64 * 1024;

function extractCalls(body: unknown): Map<string, CallMeta> {
  const map = new Map<string, CallMeta>();
  const items = Array.isArray(body) ? body : body && typeof body === "object" ? [body] : [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const req = item as { id?: unknown; method?: unknown; params?: unknown };
    if (req.method !== "tools/call") continue;
    const params = req.params && typeof req.params === "object"
      ? (req.params as { name?: unknown; arguments?: unknown })
      : {};
    const tool = typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 80) : "unknown";
    const arg_keys = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? Object.keys(params.arguments as Record<string, unknown>).sort().slice(0, 30)
      : [];
    const key = req.id !== undefined && req.id !== null ? String(req.id) : "__single__";
    map.set(key, { tool, arg_keys });
  }
  return map;
}

function sanitizeDetail(raw: unknown): string {
  const text = typeof raw === "string" ? raw : "";
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 200);
}

function inspectPayload(channel: Channel, calls: Map<string, CallMeta>, rawText: string, log: (line: string) => void) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return;
  }
  const responses = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  for (const entry of responses) {
    if (!entry || typeof entry !== "object") continue;
    const msg = entry as {
      id?: unknown;
      error?: { code?: unknown; message?: unknown };
      result?: { isError?: unknown; content?: { type?: unknown; text?: unknown }[] };
    };
    const key = msg.id !== undefined && msg.id !== null ? String(msg.id) : "__single__";
    const meta = calls.get(key) ?? (calls.size === 1 ? calls.values().next().value : undefined);
    if (!meta) continue;

    if (msg.error) {
      log("MCP_TOOL_ERROR " + JSON.stringify({
        channel,
        tool: meta.tool,
        arg_keys: meta.arg_keys,
        kind: "rpc_error",
        code: typeof msg.error.code === "number" ? msg.error.code : undefined,
        detail: sanitizeDetail(msg.error.message)
      }));
      continue;
    }

    const firstText = msg.result?.content?.find(c => c?.type === "text" && typeof c.text === "string")?.text as string | undefined;
    if (msg.result?.isError === true) {
      let errCode: string | undefined;
      if (firstText) {
        try {
          const obj = JSON.parse(firstText) as { error?: unknown };
          if (typeof obj?.error === "string" && obj.error) errCode = obj.error;
        } catch { /* non-JSON validation error */ }
      }
      if (errCode) {
        log("MCP_TOOL_ERROR " + JSON.stringify({
          channel,
          tool: meta.tool,
          arg_keys: meta.arg_keys,
          kind: "tool_error",
          error: errCode
        }));
      } else {
        log("MCP_TOOL_ERROR " + JSON.stringify({
          channel,
          tool: meta.tool,
          arg_keys: meta.arg_keys,
          kind: "validation_error",
          detail: sanitizeDetail(firstText)
        }));
      }
      continue;
    }

    if (firstText) {
      try {
        const obj = JSON.parse(firstText) as { status?: unknown; error_code?: unknown };
        if (obj?.status === "failed" && typeof obj.error_code === "string" && obj.error_code) {
          log("MCP_TOOL_ERROR " + JSON.stringify({
            channel,
            tool: meta.tool,
            arg_keys: meta.arg_keys,
            kind: "job_error",
            error: obj.error_code
          }));
        }
      } catch { /* ignore non-JSON */ }
    }
  }
}

export function observeToolCall(
  channel: Channel,
  body: unknown,
  res: ServerResponse,
  log: (line: string) => void = line => console.warn(line)
) {
  try {
    const calls = extractCalls(body);
    if (!calls.size) return;
    const chunks: Buffer[] = [];
    let captured = 0;
    let overflowed = false;
    let flushed = false;

    const record = (chunk: unknown, encoding?: unknown) => {
      if (overflowed || chunk === undefined || chunk === null || typeof chunk === "function") return;
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk)
          : Buffer.from(String(chunk), typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8");
      if (captured + buf.length > MAX_CAPTURE_BYTES) {
        overflowed = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
      captured += buf.length;
    };

    const flush = () => {
      if (flushed) return;
      flushed = true;
      if (overflowed || !chunks.length) return;
      try {
        inspectPayload(channel, calls, Buffer.concat(chunks).toString("utf8"), log);
      } catch { /* never affect response */ }
    };

    const origWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
    const origEnd = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
    res.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
      record(chunk, encoding);
      return origWrite(chunk, encoding, cb);
    }) as typeof res.write;
    res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
      record(chunk, encoding);
      flush();
      return origEnd(chunk, encoding, cb);
    }) as typeof res.end;
  } catch { /* never break MCP handling */ }
}
