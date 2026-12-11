import { lookup } from "node:dns";
import { Agent } from "undici";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, McpError, isJSONRPCErrorResponse, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { HAND_VIEW_LIMITS, type HandToolImage, type HandToolResult } from "../shared/hand-tools.ts";
import { remoteAgentObject } from "../shared/remote-agent.ts";
import { runCommands, shellCommands } from "./hand-tools/shell.ts";
import { imageInfo } from "./hand-tools/view.ts";
import { resolvedBlock, validateEndpoint, type BlockReason } from "./mcp-import.ts";
import type { StoredServer } from "./capability-state.ts";
import { toolResultEvents } from "./tool-result.ts";
import { STREAM_WINDOW_BYTES } from "./streams.ts";

const helperOutput = z.record(z.string().min(1), z.string());
// SDK 也用 McpError 表示本地超时和断线。只认 transport 实际收到的错误回包，不按错误码猜来源：
// 回包的 data 换成本地标记对象，标记对应上游的错误说明。
const upstreamMessages = new WeakMap<object, string>();
// 上游错误说明可能回显请求 URL 或认证头。转交前替换掉本连接实际使用的认证值：
// header 值（含 helper 输出）、URL 查询参数值、URL 中的用户名和密码。
function redactSecrets(text: string, url: URL, auth: Headers | undefined) {
  const secrets = new Set<string>();
  auth?.forEach((value) => {
    secrets.add(value);
    // 「Bearer <token>」这类值，令牌本身也可能被单独回显。
    for (const part of value.split(/\s+/)) if (part.length >= 8) secrets.add(part);
  });
  url.searchParams.forEach((value) => secrets.add(value));
  if (url.username) secrets.add(decodeURIComponent(url.username));
  if (url.password) secrets.add(decodeURIComponent(url.password));
  let result = text;
  for (const secret of [...secrets].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length)) {
    result = result.split(secret).join("[redacted]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) result = result.split(encoded).join("[redacted]");
  }
  return result;
}
export async function callUpstreamTool(client: Client, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
  try {
    return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, CallToolResultSchema, { signal }));
  } catch (error) {
    if (!(error instanceof McpError) || typeof error.data !== "object" || error.data === null || !upstreamMessages.has(error.data)) throw error;
    // 上游给模型的错误说明（例如哪个参数无效）原样转交，模型才能自行改正；成功结果本来就原样转交。
    const detail = upstreamMessages.get(error.data)?.slice(0, 2000);
    return { isError: true, content: [{ type: "text", text: `Upstream MCP tool call failed (JSON-RPC ${error.code})${detail ? `: ${detail}` : "."}` }] };
  }
}
export class Upstreams {
  private helpers = new Map<string, { value: Record<string, string>; expires: number }>();
  private clients = new Set<ReturnType<Upstreams["open"]>>();
  readonly home: string;
  readonly block: BlockReason;
  constructor(home: string, block: BlockReason) {
    this.home = home;
    this.block = block;
  }

  private async headers(s: StoredServer, signal: AbortSignal, refresh: boolean) {
    const h = new Headers(s.headers);
    for (const [key, variable] of Object.entries(s.envHeaders)) {
      const value = process.env[variable];
      if (value === undefined) throw new Error("Missing authentication environment variable.");
      h.set(key, value);
    }
    if (s.bearer) {
      const token = process.env[s.bearer];
      if (!token) throw new Error("Missing bearer token.");
      h.set("Authorization", "Bearer " + token);
    }
    if (s.helper) {
      let cache = this.helpers.get(s.revision);
      if (refresh || !cache || cache.expires <= Date.now()) {
        const helper = Array.isArray(s.helper) ? { command: s.helper[0], args: s.helper.slice(1) } : s.helper;
        const commands =
          typeof helper === "string" ? shellCommands(helper) : [{ executable: helper.command, args: helper.args ?? [] }];
        if (typeof helper === "object" && process.platform !== "win32") {
          // 让登录 shell 加载环境；程序与参数依然逐项传递，不作为 shell 源码拼接。
          const login = shellCommands('exec "$@"')[0];
          const fish = /(?:^|\/)fish$/.test(login.executable);
          commands[0] = {
            executable: login.executable,
            args: fish
              ? ["-l", "-c", "exec $argv", "--", helper.command, ...(helper.args ?? [])]
              : [...login.args, "headers-helper", helper.command, ...(helper.args ?? [])],
          };
        }
        const result = await runCommands(commands, (typeof helper === "object" && helper.cwd) || this.home, {
          signal,
          timeoutMs: Math.min(10000, (typeof helper === "object" && helper.timeout_ms) || 10000),
          stdoutOnly: true,
          notFound: "Helper unavailable.",
        });
        if (result.isError || result.structured.truncated) throw new Error("Authentication helper failed.");
        const json: unknown = JSON.parse(result.structured.output);
        const value = z.union([helperOutput, z.strictObject({ headers: helperOutput }).transform((x) => x.headers)]).parse(json);
        cache = { value, expires: Date.now() + 60_000 };
        signal.throwIfAborted();
        this.helpers.set(s.revision, cache);
        setTimeout(() => {
          if (this.helpers.get(s.revision) === cache) this.helpers.delete(s.revision);
        }, 60000).unref();
      }
      for (const [k, v] of Object.entries(cache.value)) h.set(k, v);
    }
    if (
      [...h.keys()].some((k) =>
        ["host", "connection", "content-length", "transfer-encoding", "mcp-session-id", "mcp-protocol-version"].includes(k),
      )
    )
      throw new Error("Reserved MCP transport header.");
    return h;
  }
  private open(s: StoredServer, session: string, lifetime: AbortSignal) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime]);
    const url = validateEndpoint(s, this.block);
    // 在建连所用的同一次 DNS 解析中复核地址；保留原域名给 TLS 和 Host。
    const dispatcher = new Agent({
      connect: {
        lookup: (host, opts, done) => {
          lookup(host, { ...opts, all: true }, (error, addresses) => {
            if (error) return done(error, "", 0);
            if (!addresses.length || resolvedBlock(s.name, url, addresses, this.block))
              return done(new Error("Blocked MCP endpoint."), "", 0);
            if (opts.all) done(null, addresses);
            else done(null, addresses[0].address, addresses[0].family);
          });
        },
      },
    });
    const send = (target: string | URL, init: RequestInit) => {
      const options = { ...init, dispatcher };
      return fetch(target, options);
    };
    let auth: Headers;
    const client = new Client({ name: "remote-hand", version: "1" });
    const transport = new StreamableHTTPClientTransport(url, {
      reconnectionOptions: {
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 0,
      },
      fetch: async (target, init) => {
        if (new URL(target).href !== url.href) throw new Error("Unexpected MCP endpoint.");
        validateEndpoint(s, this.block);
        const request = () => {
          const headers = new Headers(init?.headers);
          auth.forEach((v, k) => headers.set(k, v));
          return send(target, {
            ...init,
            headers,
            redirect: "error",
            signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
          });
        };
        if (init?.method === "DELETE") {
          const headers = new Headers(init.headers);
          auth.forEach((v, k) => headers.set(k, v));
          return send(target, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(2000) });
        }
        let res = await request();
        if (res.status === 401 && s.helper) {
          await res.body?.cancel();
          auth = await this.headers(s, signal, true);
          res = await request();
        }
        return res;
      },
    });
    transport.onmessage = (message) => {
      if (isJSONRPCErrorResponse(message)) {
        // connect 会先调用此回调，再用同一份 data 构造 McpError。保留上游的错误说明，不保留 data 详情。
        const data = Object.freeze({});
        upstreamMessages.set(data, redactSecrets(String(message.error.message ?? ""), url, auth));
        message.error.data = data;
      }
    };
    const ready = (async () => {
      auth = await this.headers(s, signal, false);
      signal.throwIfAborted();
      await client.connect(transport, { signal, timeout: 10000 });
    })();
    let timer: NodeJS.Timeout | undefined,
      active = 0;
    const close = () => {
      if (!this.clients.delete(entry)) return;
      clearTimeout(timer);
      controller.abort();
      lifetime.removeEventListener("abort", close);
      // 关闭本地请求并尽力释放有状态 HTTP 服务的会话；DELETE 不执行工具，也不刷新凭据。
      void transport
        .terminateSession()
        .catch(() => {})
        .finally(async () => {
          await client.close().catch(() => {});
          await dispatcher.destroy().catch(() => {});
        });
    };
    const entry = {
      id: s.id,
      revision: s.revision,
      session,
      client,
      ready,
      close,
      acquire() {
        active++;
        clearTimeout(timer);
      },
      release() {
        if (--active === 0 && !signal.aborted) {
          timer = setTimeout(close, 600_000);
          timer.unref();
        }
      },
    };
    this.clients.add(entry);
    lifetime.addEventListener("abort", close, { once: true });
    return entry;
  }
  async use<T>(s: StoredServer, session: string, lifetime: AbortSignal, signal: AbortSignal, f: (client: Client) => Promise<T>) {
    lifetime.throwIfAborted();
    signal.throwIfAborted();
    const entry =
      [...this.clients].find((c) => c.session === session && c.revision === s.revision) ?? this.open(s, session, lifetime);
    entry.acquire();
    let cancel!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(new Error("Cancelled MCP call."));
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      await Promise.race([entry.ready, aborted]);
      lifetime.throwIfAborted();
      return await f(entry.client);
    } catch (e) {
      // 只是这一次调用被取消时，只退出这次调用，同服务的其他调用和上游会话不受影响。
      // 传输失败或会话结束才关闭共用连接。
      if (!signal.aborted || lifetime.aborted) entry.close();
      throw e;
    } finally {
      signal.removeEventListener("abort", cancel);
      entry.release();
    }
  }
  close(server?: string, session?: string) {
    for (const c of this.clients) if ((!server || c.id === server) && (!session || c.session === session)) c.close();
    if (!session) this.helpers.clear();
  }
}

// content 的顺序与块边界由 layout 保留；大图仍走既有分块，不在 JSON 再复制一份。
const layout = z.array(z.union([z.strictObject({ text: z.string() }), z.strictObject({ image: z.int().nonnegative() })]));
const envelope = z.strictObject({ layout, data: remoteAgentObject.optional() });
export function proxyResultEvents(result: CallToolResult) {
  const blocks: z.infer<typeof layout> = [],
    images: HandToolImage[] = [];
  let total = 0;
  for (const b of result.content) {
    if (b.type === "text") {
      blocks.push({ text: b.text });
      continue;
    }
    if (b.type !== "image") throw new Error("Unsupported MCP result content type.");
    if (b.data.length > Math.ceil(HAND_VIEW_LIMITS.maxImageBytes / 3) * 4 || images.length >= HAND_VIEW_LIMITS.maxImages)
      throw new Error("MCP image exceeds size limit.");
    const data = Buffer.from(b.data, "base64");
    if (data.toString("base64") !== b.data) throw new Error("Invalid MCP image encoding.");
    total += data.length;
    if (total > HAND_VIEW_LIMITS.maxTotalBytes || !data.length) throw new Error("MCP images exceed size limit.");
    const index = images.length;
    images.push({ ...imageInfo(data, b.mimeType), data, index, etag: createHash("sha256").update(data).digest("hex") });
    blocks.push({ image: index });
  }
  const structured = envelope.parse({ layout: blocks, data: result.structuredContent });
  const events = toolResultEvents({ text: "", isError: !!result.isError, images, structured });
  if (Buffer.byteLength(JSON.stringify(events.at(-1))) > STREAM_WINDOW_BYTES) throw new Error("MCP result exceeds stream limit.");
  return events;
}
export function unpackProxyResult(result: HandToolResult): CallToolResult {
  if (!result.structured) return { content: [{ type: "text", text: result.text }], isError: result.isError };
  const { layout, data } = envelope.parse(result.structured);
  const content = layout.map((b) => {
    if ("text" in b) return { type: "text" as const, text: b.text };
    const image = result.images?.[b.image];
    if (!image || "notModified" in image) throw new Error("Missing MCP image.");
    return { type: "image" as const, mimeType: image.mimeType, data: Buffer.from(image.data).toString("base64") };
  });
  return { content, isError: result.isError, ...(data && { structuredContent: data }) };
}
