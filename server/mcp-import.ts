import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as toml } from "smol-toml";
import { z } from "zod";
import type { McpImportCandidate, McpImportSource, McpImportPreview } from "../shared/hand-capabilities.ts";
import { configSchema, type McpConfig, type StoredServer } from "./capability-state.ts";

const map = z.record(z.string(), z.unknown());
const headers = z.record(z.string(), z.string());
const list = z.array(z.string().min(1));
export type BlockReason = (name: string, url: URL) => "paseo" | "remote-hand" | undefined;
// 同 URL 可有多个账号。重新导入优先匹配原来源，避免替换另一项的凭据。
export function duplicate(servers: readonly StoredServer[], source: McpImportSource, key: string, url: URL) {
  return (
    servers.find((s) => s.origin.type === "imported" && s.origin.source === source && s.origin.entryName === key) ??
    servers.find((s) => s.name === key && new URL(s.url).href === url.href) ??
    servers.find((s) => s.name === key) ??
    servers.find((s) => new URL(s.url).href === url.href)
  );
}
export function resolvedBlock(name: string, url: URL, addresses: readonly { address: string }[], block: BlockReason) {
  for (const { address } of addresses) {
    const resolved = new URL(url.href);
    resolved.hostname = address.includes(":") ? "[" + address + "]" : address;
    const reason = block(name, resolved);
    if (reason) return reason;
  }
}
export async function endpointBlock(name: string, url: URL, block: BlockReason) {
  const literal = block(name, url);
  if (literal || isIP(url.hostname.replace(/^\[|\]$/g, ""))) return literal;
  // 仅当端口或路由可能属于本机服务时解析别名。离线可保存配置，真正连接时再复核实际地址。
  const probe = new URL(url.href);
  probe.hostname = "127.0.0.1";
  if (!block(name, probe)) return;
  return resolvedBlock(name, url, await lookup(url.hostname, { all: true }).catch(() => []), block);
}
export function validateEndpoint(config: McpConfig, block: BlockReason) {
  const url = new URL(config.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error("Use an HTTP URL without embedded credentials or fragment.");
  const reason = block(config.name, url);
  if (reason) throw new Error(reason === "paseo" ? "Use hand_paseo for this endpoint." : "Cannot proxy Remote Hand itself.");
  return url;
}
type ImportRow = {
  candidate: McpImportCandidate;
  config?: McpConfig;
  allow?: string[];
  denied?: string[];
  exposure?: StoredServer["exposure"];
};
export async function readImport(
  source: McpImportSource,
  home: string,
  codexHome: string,
  servers: readonly StoredServer[],
  block: BlockReason,
) {
  const file = {
    codex: join(codexHome, "config.toml"),
    claude: join(home, ".claude.json"),
    pi: join(home, ".pi/agent/mcp.json"),
    antigravity: join(home, ".gemini/antigravity/mcp_config.json"),
  }[source];
  const preview: McpImportPreview = { source, file, candidates: [] };
  const rows = new Map<string, ImportRow>();
  try {
    const raw = await readFile(file, "utf8");
    const top = map.parse(source === "codex" ? toml(raw) : JSON.parse(raw));
    const entries = map.parse(top[source === "codex" ? "mcp_servers" : "mcpServers"] ?? {});
    for (const [key, value] of Object.entries(entries)) {
      const candidate: McpImportCandidate = { key, name: key, transport: "unknown", importable: false, copiedSecretHeaders: [] };
      const row: ImportRow = { candidate };
      rows.set(key, row);
      preview.candidates.push(candidate);
      try {
        const s = map.parse(value);
        const rawUrl = s.url ?? s.serverUrl ?? s.httpUrl;
        const url = typeof rawUrl === "string" ? new URL(rawUrl) : undefined;
        if (url && ["http:", "https:"].includes(url.protocol)) candidate.url = url.origin;
        const transport = s.type ?? s.transport;
        if (transport === "sse" || transport === "stdio") candidate.transport = transport;
        else if (transport === "http" || transport === "streamable-http" || transport === "streamableHttp") candidate.transport = "http";
        else if (transport === undefined) candidate.transport = s.command ? "stdio" : url ? "http" : "unknown";
        const blocked = await endpointBlock(key, url ?? new URL("http://invalid.invalid"), block);
        if (blocked) candidate.reason = blocked;
        else if (
          s.oauth ||
          s.oauth_resource ||
          s.scopes ||
          s.auth === "oauth" ||
          (typeof s.auth === "object" && s.auth !== null) ||
          s.type === "claudeai-proxy" ||
          s.type === "oauth" ||
          /^claude\.ai\b/i.test(key) ||
          url?.hostname === "claude.ai"
        )
          candidate.reason = "oauth";
        else if (candidate.transport === "sse" || candidate.transport === "stdio") candidate.reason = candidate.transport;
        else if (!url || candidate.transport !== "http")
          candidate.reason = "invalid";
        if (candidate.reason) continue;
        const fixed = headers.parse(s.http_headers ?? s.headers ?? {});
        const env = headers.parse(s.env_http_headers ?? {});
        let bearer = s.bearer_token_env_var;
        for (const [name, v] of Object.entries(fixed)) {
          // Pi 也接受 $VAR；每个 header 独立运行命令的写法不是 JSON headersHelper。
          if (source === "pi" && v.startsWith("!")) throw new Error("Unsupported per-header command.");
          const value =
            source === "pi"
              ? v.replace(
                  /^(Bearer )?\$([A-Za-z_][A-Za-z0-9_]*)$/i,
                  (_, prefix, variable) => (prefix ?? "") + "${" + variable + "}",
                )
              : v;
          const token = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/i.exec(value);
          if (token && name.toLowerCase() === "authorization") {
            bearer = token[1];
            delete fixed[name];
            continue;
          }
          const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
          if (m) {
            env[name] = m[1];
            delete fixed[name];
          }
        }
        const config = configSchema.parse({
          name: key,
          url: url!.href,
          headers: fixed,
          envHeaders: env,
          bearer,
          helper: s.http_headers_helper ?? s.headersHelper,
        });
        validateEndpoint(config, block);
        const allowed = s.enabled_tools ?? s.tools;
        row.allow = allowed === undefined ? undefined : list.parse(allowed);
        if (source === "pi" && (s.exposure !== undefined || s.toolExposure !== undefined)) {
          const mode = z.enum(["hidden", "direct", "deferred", "codemode", "codemode-deferred"]);
          const rules = z.record(z.string(), mode).parse(s.toolExposure ?? {});
          row.exposure = {
            fallback: mode.parse(s.exposure ?? "codemode") !== "hidden",
            byName: Object.fromEntries(Object.entries(rules).map(([name, m]) => [name, m !== "hidden"])),
          };
        }
        row.denied = list.parse(s.disabled_tools ?? s.disabledTools ?? []);
        row.config = config;
        candidate.importable = true;
        candidate.copiedSecretHeaders = Object.keys(fixed);
        const dup = duplicate(servers, source, key, url!);
        if (dup) {
          candidate.duplicateOf = dup.id;
          candidate.changedFields = (["name", "url", "headers", "envHeaders", "bearer", "helper"] as const).filter(
            (k) => JSON.stringify(dup[k]) !== JSON.stringify(config[k]),
          );
          if (
            JSON.stringify(dup.allow) !== JSON.stringify(row.allow ?? null) ||
            JSON.stringify(dup.denied) !== JSON.stringify(row.denied) ||
            JSON.stringify(dup.exposure) !== JSON.stringify(row.exposure)
          )
            candidate.changedFields.push("tools");
        }
      } catch {
        candidate.reason = "invalid";
        candidate.importable = false;
        delete row.config;
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") preview.file = null;
    else preview.error = "Could not parse the source configuration.";
  }
  return { preview, rows };
}
