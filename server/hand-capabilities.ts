import { createHash, randomUUID } from "node:crypto";
import { hostname, homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { handCapabilities, handSkills, handMcp, type McpImportSource, type McpServerRow } from "../shared/hand-capabilities.ts";
import { HandSkills } from "./hand-tools/skills.ts";
import { Upstreams, callUpstreamTool, proxyResultEvents } from "./mcp-client.ts";
import { duplicate, endpointBlock, readImport, validateEndpoint, type BlockReason } from "./mcp-import.ts";
import { configSchema, upstreamTool, type Grants, type McpConfig, type StoredServer } from "./capability-state.ts";
import { localDaemonAddress } from "./daemon-location.mjs";
import { Snapshots } from "./snapshots.ts";
import type { StateStore } from "./state.ts";
import { STREAM_WINDOW_BYTES } from "./streams.ts";

const now = () => new Date().toISOString();
// Pi 对原始工具名先匹配精确项，再按配置顺序匹配星号，最后用服务默认值。
function wildcard(pattern: string, name: string) {
  const pieces = pattern.split("*"),
    start = pieces.shift()!,
    end = pieces.pop()!;
  if (!name.startsWith(start) || !name.endsWith(end)) return false;
  let pos = start.length;
  for (const p of pieces) {
    pos = name.indexOf(p, pos);
    if (pos < 0) return false;
    pos += p.length;
  }
  return pos <= name.length - end.length;
}
function enabled(s: StoredServer, t: string) {
  if (s.denied.includes(t) || (s.allow && !s.allow.includes(t))) return false;
  if (!s.exposure || s.explicitlyEnabled?.includes(t)) return true;
  const { byName, fallback } = s.exposure;
  if (Object.hasOwn(byName, t)) return byName[t];
  return Object.entries(byName).find(([p]) => p.includes("*") && wildcard(p, t))?.[1] ?? fallback;
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function row(s: StoredServer): McpServerRow {
  return {
    id: s.id,
    name: s.name,
    url: new URL(s.url).origin,
    origin: s.origin,
    enabled: s.enabled,
    lastTest: s.lastTest,
    auth: {
      headerNames: Object.keys(s.headers),
      envHeaderNames: Object.keys(s.envHeaders),
      bearerTokenEnvVar: s.bearer,
      hasHelper: !!s.helper,
    },
    tools: s.tools?.map(({ name, description }) => ({ name, description, enabled: enabled(s, name) })) ?? null,
  };
}
function makeServer(config: McpConfig, origin: StoredServer["origin"]): StoredServer {
  return {
    ...config,
    id: randomUUID(),
    revision: randomUUID(),
    origin,
    enabled: false,
    lastTest: null,
    tools: null,
    allow: null,
    denied: [],
  };
}
export function blockedEndpoint(paseoHome: string, ownPort: () => number | undefined): BlockReason {
  return (name, url) => {
    if (name.toLowerCase() === "paseo") return "paseo";
    if (name.toLowerCase() === "remote-hand") return "remote-hand";
    const host = url.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "");
    const local =
      ["localhost", "::1", "::", "0.0.0.0", hostname().toLowerCase()].includes(host) ||
      /^(127\.|::ffff:(?:7f|127\.))/.test(host) ||
      host.endsWith(".localhost") ||
      Object.values(networkInterfaces())
        .flat()
        .some((v) => v?.address.toLowerCase() === host);
    if (local) {
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      if (port === ownPort()) return "remote-hand";
      if (/^\/mcp\/agents(?:\/|$)/.test(url.pathname)) return "paseo";
      try {
        const address = localDaemonAddress(JSON.parse(readFileSync(join(paseoHome, "paseo.pid"), "utf8")).listen);
        if (address.startsWith("ws") && Number(new URL(address).port || 80) === port) return "paseo";
      } catch {
        /* Unix socket 没有可导入的 HTTP 监听地址。 */
      }
    }
  };
}

export function createCapabilities(
  store: StateStore,
  block: BlockReason,
  home = homedir(),
  codexHome = process.env.CODEX_HOME || join(home, ".codex"),
) {
  const skills = new HandSkills(store, home, codexHome);
  const clients = new Upstreams(home, block);
  const lifetime = new AbortController();
  const servers = () => store.current.capabilities.servers;
  const find = (id: string) => {
    const s = servers().find((s) => s.id === id);
    if (!s) throw new Error("MCP server no longer exists.");
    return s;
  };
  // 失败原因进快照，界面才能区分「扫描失败」和「没有 skill」；已有的上次结果继续展示。
  let scanError: string | null = null;
  const snapshots = new Snapshots(() => ({
    skills: skills.rows,
    skillIssues: skills.issues,
    scannedAt: skills.scannedAt,
    skillScanError: scanError,
    mcpServers: servers().map(row),
    restrictedBrains: Object.values(store.current.brains).filter((b) => !b.revoked && b.policy === "restricted").length,
  }));
  function write(fn: (servers: StoredServer[]) => void) {
    store.update((state) => fn(state.capabilities.servers));
    snapshots.changed();
  }
  function edit(id: string, fn: (server: StoredServer) => void) {
    find(id);
    write((ss) => fn(ss.find((s) => s.id === id)!));
  }
  const previews = new Map<McpImportSource, string>();
  async function sourceData(source: McpImportSource) {
    const { preview, rows } = await readImport(source, home, codexHome, servers(), block);
    return { preview, rows, digest: sha(JSON.stringify([...rows])) };
  }
  const operations = {
    async importPreview(source: McpImportSource) {
      const { preview, digest } = await sourceData(source);
      previews.set(source, digest);
      return preview;
    },
    async importApply(source: McpImportSource, items: { key: string; onDuplicate: "skip" | "replace" | "add" }[]) {
      const { rows, digest } = await sourceData(source);
      if (previews.get(source) !== digest) throw new Error("Import preview changed. Preview the configuration again.");
      // 写入前检查：两项替换同一个已有服务时整批拒绝，不做部分写入。
      const targets = new Map<string, string>();
      for (const { key, onDuplicate } of items) {
        const config = rows.get(key)?.config;
        if (onDuplicate !== "replace" || !config) continue;
        const dup = duplicate(servers(), source, key, new URL(config.url));
        if (!dup) continue;
        const other = targets.get(dup.id);
        if (other !== undefined)
          throw new Error(`"${other}" and "${key}" would both replace "${dup.name}". Choose add or skip for one of them.`);
        targets.set(dup.id, key);
      }
      let added = 0,
        replaced = 0,
        skipped = 0;
      const closed: string[] = [];
      write((ss) => {
        const existing = ss.slice(); // 此批新加或替换的条目不参与同批去重。
        for (const { key, onDuplicate } of items) {
          const r = rows.get(key);
          if (!r?.config) throw new Error("Cannot import this entry.");
          const entry = makeServer(r.config, { type: "imported", source, entryName: key, at: now() });
          entry.allow = r.allow ?? null;
          entry.denied = r.denied ?? [];
          entry.exposure = r.exposure;
          const dup = duplicate(existing, source, key, new URL(entry.url));
          if (dup && onDuplicate === "skip") {
            skipped++;
            continue;
          }
          if (dup && onDuplicate === "replace") {
            if (r.candidate.duplicateOf !== dup.id) throw new Error("Duplicate changed. Preview again.");
            ss[ss.findIndex(s => s.id === dup.id)] = { ...entry, id: dup.id };
            closed.push(dup.id);
            replaced++;
          } else {
            ss.push(entry);
            added++;
          }
        }
      });
      for (const id of closed) clients.close(id);
      previews.delete(source);
      return { added, replaced, skipped };
    },
    async add(input: { name: string; url: string; headers: Record<string, string>; headersHelper?: string }) {
      const cfg = configSchema.parse({
        name: input.name,
        url: input.url,
        headers: input.headers,
        helper: input.headersHelper,
        envHeaders: {},
      });
      const url = validateEndpoint(cfg, block);
      if (await endpointBlock(cfg.name, url, block)) throw new Error("Cannot proxy a local Paseo or Remote Hand endpoint.");
      const s = makeServer(cfg, { type: "manual", at: now() });
      write((ss) => ss.push(s));
      return { id: s.id };
    },
    async update(input: {
      id: string;
      name?: string;
      url?: string;
      headers?: Record<string, string>;
      headersHelper?: string | null;
    }) {
      const before = find(input.id);
      const endpoint = { ...before, name: input.name ?? before.name, url: input.url ?? before.url };
      if (endpoint.name === before.name && new URL(endpoint.url).href === new URL(before.url).href &&
          (input.headers === undefined || isDeepStrictEqual(input.headers, before.headers)) &&
          (input.headersHelper === undefined || (input.headersHelper ?? undefined) === before.helper)) return;
      if (await endpointBlock(endpoint.name, validateEndpoint(endpoint, block), block))
        throw new Error("Cannot proxy a local Paseo or Remote Hand endpoint.");
      edit(input.id, (s) => {
        if (s.revision !== before.revision) throw new Error("MCP configuration changed; reopen the editor.");
        if (input.name !== undefined) s.name = input.name;
        if (input.url !== undefined) s.url = input.url;
        if (input.headers !== undefined) s.headers = input.headers;
        if (input.headersHelper !== undefined) s.helper = input.headersHelper ?? undefined;
        validateEndpoint(s, block);
        Object.assign(s, { revision: randomUUID(), enabled: false, tools: null, lastTest: null });
      });
      clients.close(input.id);
    },
    remove(id: string) {
      find(id);
      write((ss) =>
        ss.splice(
          ss.findIndex((s) => s.id === id),
          1,
        ),
      );
      clients.close(id);
    },
    async test(id: string, signal: AbortSignal = lifetime.signal, enable = false) {
      const s = find(id),
        sid = randomUUID(),
        stop = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(30000)]);
      let stage = "MCP initialize failed. Check the endpoint and authentication.";
      try {
        const tools = await clients.use(s, sid, stop, stop, async (client) => {
          stage = "MCP tools/list failed or the catalog exceeded its limits.";
          const all: NonNullable<StoredServer["tools"]> = [],
            cursors = new Set<string>(),
            names = new Set<string>();
          let cursor: string | undefined,
            size = 0;
          do {
            const page = await client.listTools(cursor ? { cursor } : {}, { signal: stop });
            for (const { name, description, inputSchema } of page.tools) {
              const t = upstreamTool.parse({ name, description, inputSchema });
              const bytes = Buffer.byteLength(JSON.stringify(t));
              if (
                bytes + Buffer.byteLength(s.name) + 256 > STREAM_WINDOW_BYTES ||
                (size += bytes) > 16 * 1024 * 1024 ||
                all.length >= 4096 ||
                names.has(name)
              )
                throw new Error();
              names.add(name);
              all.push(t);
            }
            cursor = page.nextCursor;
            if (cursor && (cursors.has(cursor) || cursors.size >= 4096)) throw new Error();
            if (cursor) cursors.add(cursor);
          } while (cursor);
          return all;
        });
        stop.throwIfAborted();
        edit(id, (current) => {
          if (current.revision !== s.revision) throw new Error();
          current.tools = tools;
          current.lastTest = { at: now(), ok: true };
          if (enable) current.enabled = true;
        });
        return { ok: true, toolCount: tools.length };
      } catch {
        const error = stop.aborted ? "MCP test timed out or was cancelled." : stage;
        if (servers().some((t) => t.id === id && t.revision === s.revision))
          edit(id, (t) => {
            t.lastTest = { at: now(), ok: false, error };
          });
        return { ok: false, error };
      } finally {
        clients.close(undefined, sid);
      }
    },
    async setEnabled(id: string, value: boolean, signal?: AbortSignal) {
      if (value && !find(id).enabled) {
        const r = await operations.test(id, signal, true);
        if (!r.ok) throw new Error(r.error);
        return;
      }
      edit(id, (s) => {
        s.enabled = value;
        if (!value) s.revision = randomUUID();
      });
      if (!value) clients.close(id);
    },
    setToolEnabled(id: string, tool: string, value: boolean) {
      edit(id, (s) => {
        if (!s.tools?.some((t) => t.name === tool)) throw new Error("Unknown MCP tool.");
        s.denied = s.denied.filter((n) => n !== tool);
        if (!value) s.denied.push(tool);
        if (s.exposure)
          s.explicitlyEnabled = [...(s.explicitlyEnabled ?? []).filter((n) => n !== tool), ...(value ? [tool] : [])];
        if (value && s.allow && !s.allow.includes(tool)) s.allow.push(tool);
      });
    },
  };
  async function scan() {
    try {
      await skills.scan(lifetime.signal);
      scanError = null;
    } catch (error) {
      scanError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      snapshots.changed();
    }
  }
  async function capture(full: boolean): Promise<Grants> {
    if (store.current.capabilities.selected.length && !skills.rows.length) await scan();
    const routes: Grants["routes"] = [],
      names = new Set<string>();
    let bytes = 0;
    for (const s of full ? servers() : []) {
      if (!s.enabled) continue;
      for (const t of s.tools ?? []) {
        if (!enabled(s, t.name)) continue;
        const base = ("hm_" + s.name + "_" + t.name).replace(/[^a-zA-Z0-9_-]/g, "_");
        let name = base,
          n = 0;
        while (name.length > 46 || names.has(name))
          name = base.slice(0, 41) + "_" + sha(JSON.stringify([s.id, t.name, n++])).slice(0, 4);
        names.add(name);
        const tool = { ...t, name, description: "[hand · " + s.name + "] " + (t.description ?? "") };
        bytes += Buffer.byteLength(JSON.stringify(tool));
        if (routes.length >= 16384 || bytes > 16 * 1024 * 1024)
          throw new Error("Selected MCP catalog exceeds the session limit.");
        routes.push({
          server: s.id,
          revision: s.revision,
          upstream: t.name,
          tool,
        });
      }
    }
    return { skills: skills.index(), routes, ticket: randomUUID() };
  }
  async function call(
    grants: Grants,
    tool: string,
    args: Record<string, unknown>,
    sessionLife: AbortSignal,
    signal: AbortSignal,
    authorize: () => Promise<boolean>,
  ) {
    const r = grants.routes.find((r) => r.tool.name === tool);
    const check = async () => {
      if (!r || !(await authorize())) throw new Error("MCP tool is not authorized in this session.");
      signal.throwIfAborted();
      const s = servers().find((s) => s.id === r.server);
      if (!s?.enabled || s.revision !== r.revision || !enabled(s, r.upstream) || !s.tools?.some((t) => t.name === r.upstream))
        throw new Error("MCP service or tool is no longer enabled.");
      return s;
    };
    const denied = [{
      type: "result" as const,
      text: "MCP service or tool is no longer enabled or authorized for this session.",
      isError: true,
    }];
    const s = await check().catch(() => undefined);
    if (!s) return denied;
    try {
      const result = await clients.use(s, grants.ticket, sessionLife, signal, async (client) => {
        // 懒连接期间可能撤权。权限拒绝不是连接故障，不抛给共用客户端的错误回收逻辑。
        if (!await check().catch(() => undefined)) return null;
        return callUpstreamTool(client, r!.upstream, args, signal);
      });
      if (!result) return denied;
      try {
        return proxyResultEvents(result);
      } catch {
        return [{ type: "result" as const, text: "Unsupported MCP result content or size limit exceeded.", isError: true }];
      }
    } catch {
      return [{ type: "result" as const, text: "MCP result unknown; do not automatically retry.", isError: true }];
    }
  }
  return {
    skills,
    operations,
    snapshots,
    capture,
    call,
    scan,
    closeSession: (ticket: string) => clients.close(undefined, ticket),
    register(server: PluginServerContext) {
      // 宿主在订阅 handler 返回的 Promise 完成时就会关闭订阅，所以这里同步返回，
      // 扫描放在后台；扫描结束（成功或失败）后才开始推送，避免首帧是空列表。
      server.handle(handCapabilities.watch, (_, ctx) => {
        void scan().catch(() => {}).finally(() => snapshots.watch(ctx));
      });
      server.handle(handCapabilities.rescan, async () => {
        await scan();
        return null;
      });
      server.handle(handSkills.set, ({ selected }) => {
        skills.set(selected);
        snapshots.changed();
        return null;
      });
      server.handle(handMcp.importPreview, ({ source }) => operations.importPreview(source));
      server.handle(handMcp.importApply, ({ source, items }) => operations.importApply(source, items));
      server.handle(handMcp.add, (input) => operations.add(input));
      server.handle(handMcp.update, async (input) => {
        await operations.update(input);
        return null;
      });
      server.handle(handMcp.remove, ({ id }) => {
        operations.remove(id);
        return null;
      });
      server.handle(handMcp.test, ({ id }) => operations.test(id));
      server.handle(handMcp.setEnabled, async ({ id, enabled }) => {
        await operations.setEnabled(id, enabled);
        return null;
      });
      server.handle(handMcp.setToolEnabled, ({ id, tool, enabled }) => {
        operations.setToolEnabled(id, tool, enabled);
        return null;
      });
    },
    close() {
      lifetime.abort();
      clients.close();
    },
  };
}
export type HandCapabilities = ReturnType<typeof createCapabilities>;
