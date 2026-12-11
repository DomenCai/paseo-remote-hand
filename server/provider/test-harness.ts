// brain ↔ hand 回环测试的公共夹具：内存端口、假的 Paseo API 和等待工具。
// 文件名不以 .test.ts 结尾，npm test 不会单独运行它；各任务在自己的测试文件里导入，避免争用同一个测试文件。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { PaseoAgentHandle, PaseoAgentTimelineEvent, PaseoApi, PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client";
import type { PluginHookPayload, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { RemoteAgentPort, RemoteAgentStream } from "../../shared/remote-agent.ts";
import { sessionConnectionWatch, type SessionConnectionSnapshot, type SessionConnectionStatus } from "../../shared/session-connection.ts";
import { toRemoteJson } from "../remote-agent-stream.ts";
import type { createHandProvider } from "./index.ts";

type Handler = Parameters<RemoteAgentPort["handle"]>[1];

export function loopback() {
  const link = new AbortController();
  const left = new Map<string, Handler>();
  const right = new Map<string, Handler>();
  const opened: RemoteAgentStream[] = [];
  function endpoint(own: Map<string, Handler>, peer: Map<string, Handler>): RemoteAgentPort {
    return {
      signal: link.signal,
      handle(method, handler) {
        assert.ok(!own.has(method), `duplicate handler: ${method}`);
        own.set(method, handler);
        return () => { own.delete(method); };
      },
      async request(method, params, caller) {
        const signal = caller ? AbortSignal.any([caller, link.signal]) : link.signal;
        signal.throwIfAborted();
        const reply = await peer.get(method)!(toRemoteJson(params), signal);
        signal.throwIfAborted();
        return toRemoteJson(reply);
      },
      async *open(method, params, caller) {
        opened.push(method);
        const released = new AbortController();
        const signal = AbortSignal.any(caller ? [caller, link.signal, released.signal] : [link.signal, released.signal]);
        try {
          signal.throwIfAborted();
          const stream = peer.get(method)!(toRemoteJson(params), signal);
          assert.ok(Symbol.asyncIterator in stream);
          for await (const event of stream) {
            signal.throwIfAborted();
            yield toRemoteJson(event);
          }
        } finally {
          released.abort();
        }
      },
    };
  }
  return { brain: endpoint(left, right), hand: endpoint(right, left), opened, disconnect: () => link.abort() };
}

type State = NonNullable<Awaited<ReturnType<PaseoAgentHandle["refresh"]>>>["agent"];
type Item = Awaited<ReturnType<PaseoAgentHandle["timeline"]["refetch"]>>["entries"][number]["item"];
type OpenHook = (payload: PluginHookPayload<"agent.open.before">) => Promise<PluginSessionOpenRequest | undefined>;
type AgentHook = (payload: { agent: { id: string; metadata?: unknown }; turnId?: string; outcome?: { kind: string } }) => Promise<void>;

type CatalogEntry = Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>>["entries"][number];

export function fakePaseo(extraProviders: CatalogEntry[] = [], providerBases: Record<string, string> = {}) {
  const hooks = new Map<string, OpenHook | AgentHook>();
  const agentHook = (name: string, agent: { id: string; metadata?: unknown }, turnId?: string, outcome?: { kind: string }) =>
    (hooks.get(name) as AgentHook | undefined)?.({ agent, turnId, outcome });
  const records = new Map<string, ReturnType<typeof record>>();
  // 新建的 agent 是否一开始就返回过期快照（agent 在第一次发送提示时才创建，来不及在创建后再打开）。
  let staleSnapshotForNewAgents = false;
  const titles = new Map<string, string>();
  const responses: unknown[] = [];

  function record(cwd: string, opts: PaseoWorkspaceAgentCreateOptions, launch?: PluginSessionOpenRequest) {
    const id = opts.agentId!;
    const provider = opts.config.provider.split("/")[0];
    let metadata = opts.metadata;
    let staleTimelineSnapshot = staleSnapshotForNewAgents;
    const listeners = new Set<(event: PaseoAgentTimelineEvent) => void>();
    const epoch = "timeline-epoch";
    const rows: Array<{ item: Item; turnId?: string; seqStart: number; seqEnd: number; timestamp: string }> = [];
    let sequence = 0;
    let turns = 0;
    let active: string | null = null;
    let pending: State["pendingPermissions"] = [];
    const pendingTool = new AbortController();

    function emit(event: PaseoAgentTimelineEvent["event"]) {
      for (const listener of listeners) listener({ agentId: id, event, timestamp: new Date().toISOString() } as PaseoAgentTimelineEvent);
    }
    function row(item: Item, start?: number) {
      const latest = ++sequence;
      const entry = { item, turnId: active ?? undefined, seqStart: start ?? latest, seqEnd: latest, timestamp: new Date().toISOString() };
      const existing = rows.findIndex((row) => row.seqStart === entry.seqStart);
      if (existing < 0) rows.push(entry);
      else rows[existing] = entry;
      emit({ type: "timeline", provider, item });
      return entry.seqStart;
    }
    async function startAutonomous() {
      assert.equal(active, null);
      active = `autonomous-turn-${++turns}`;
      await agentHook("agent.turn.before", { id, metadata }, active);
      emit({ type: "turn_started", provider, turnId: active });
      return active;
    }
    function finish(state: "completed" | "canceled", { silent = false, notify = true } = {}) {
      if (!active) return;
      const turnId = active;
      active = null;
      const notification = notify ? agentHook("agent.turn.after", { id, metadata }, turnId, { kind: state }) : undefined;
      if (!silent) emit(state === "completed" ? { type: "turn_completed", provider, turnId } :
        { type: "turn_canceled", provider, turnId, reason: "Cancelled" });
      return notification;
    }
    function snapshot(): State {
      return {
        id, cwd, provider, metadata, pendingPermissions: pending, status: active ? "running" : "idle",
        lastUserMessageAt: rows.findLast(({ item }) => item.type === "user_message")?.timestamp ?? null,
        activeTurn: active ? { turnId: active, startedAt: null } : null,
      } as State;
    }
    const handle = {
      id,
      refresh: async () => ({ agent: snapshot(), project: null }),
      current: snapshot,
      async setMetadata(patch: Parameters<PaseoAgentHandle["setMetadata"]>[0]) {
        metadata = { ...metadata, ...patch };
      },
      async send(text: string, options: { messageId: string; activeTurnBehavior?: string }) {
        if (!active || options.activeTurnBehavior !== "steer") {
          active = `turn-${++turns}`;
          await agentHook("agent.turn.before", { id, metadata }, active);
          emit({ type: "turn_started", provider, turnId: active });
        }
        row({ type: "user_message", text, messageId: options.messageId, clientMessageId: options.messageId });
      },
      async respondToPermission(input: Parameters<PaseoAgentHandle["respondToPermission"]>[0]) {
        responses.push(input);
        pending = pending.filter(({ id }) => id !== input.requestId);
        emit({ type: "permission_resolved", provider, requestId: input.requestId, resolution: input.response });
      },
      timeline: {
        subscribe(handler: (event: PaseoAgentTimelineEvent) => void) {
          listeners.add(handler);
          return Object.assign(() => { listeners.delete(handler); }, { ready: Promise.resolve() });
        },
        async refetch(options: Parameters<PaseoAgentHandle["timeline"]["refetch"]>[0]) {
          const min = options?.cursor?.seq ?? 0;
          const remaining = rows.filter(({ seqEnd }) => seqEnd > min);
          const limit = options?.limit ?? remaining.length;
          const tail = options?.direction === "tail";
          const entries = tail ? remaining.slice(-limit) : remaining.slice(0, limit);
          return {
            entries, agent: staleTimelineSnapshot ? { ...snapshot(), metadata: opts.metadata, lastUserMessageAt: null } : snapshot(),
            epoch, error: null, reset: false, window: { maxSeq: sequence },
            endCursor: entries.length ? { epoch, seq: tail ? sequence : Math.max(...entries.map(({ seqEnd }) => seqEnd)) } : null,
            hasNewer: !tail && remaining.length > entries.length,
          };
        },
      },
    };
    // SAFETY: 测试只调用此夹具提供的方法，不使用其余宿主接口。
    const agentHandle = handle as unknown as PaseoAgentHandle;

    return {
      opts, handle: agentHandle, launch, row, startAutonomous, finish, pendingTool, listeners, snapshot,
      useStaleTimelineSnapshot(value: boolean) { staleTimelineSnapshot = value; },
      requestPermission() {
        const request = {
          id: "permission-1", provider, name: "AskUserQuestion", kind: "question" as const,
          input: { question: "Continue?" },
        };
        pending = [request];
        emit({ type: "permission_requested", provider, request });
      },
    };
  }

  async function openAgent(cwd: string, opts: PaseoWorkspaceAgentCreateOptions, reason: "create" | "resume" = "create") {
    return (hooks.get("agent.open.before") as OpenHook | undefined)?.({ request: {
      agentId: opts.agentId!, workspaceId: "workspace", cwd, provider: opts.config.provider.split("/")[0],
      reason, purpose: "interactive", tools: [], labels: {}, metadata: opts.metadata ?? {},
      env: {}, mcpServers: {}, title: opts.title ?? null, background: opts.background ?? false,
    } });
  }

  const created: { id: string; workspaceDirectory: string; background: boolean }[] = [];
  function workspaceHandle(cwd: string, id = `wks_open:${cwd}`) {
    return {
      id,
      name: titles.get(cwd) ?? null,
      async refresh() { return created.find((entry) => entry.id === id) ?? null; },
      async setTitle(title: string) { titles.set(cwd, title); },
      agents: { async create(opts: PaseoWorkspaceAgentCreateOptions) {
        const result = await openAgent(cwd, opts);
        const agent = record(cwd, opts, result);
        records.set(agent.handle.id, agent);
        return agent.handle;
      } },
    };
  }
  const api = {
    config: { async get() {
      const providers = Object.fromEntries(Object.entries({ "claude-sub": "claude", ...providerBases })
        .map(([id, base]) => [id, { extends: base }]));
      return { config: { providers } };
    } },
    providers: {
      async snapshot() {
        return { entries: [
          { provider: "claude-sub", label: "Claude", status: "loading", enabled: true, defaultModeId: "default" },
          { provider: "private", label: "Private", status: "loading" },
          { provider: "remote-hand-0123456789ab", label: "Mac mini", status: "loading" },
          ...extraProviders,
        ] };
      },
      async listModels(provider: string) {
        if (provider === "claude-sub") return { models: [{ id: "claude/sonnet", label: "Sonnet 5.5", isDefault: true }] };
        assert.equal(provider, "private", `unexpected provider: ${provider}`);
        return { models: [] };
      },
      async listModes(provider: string) {
        if (provider === "claude-sub") return { modes: [{ id: "default", label: "Default" }] };
        assert.equal(provider, "private", `unexpected provider: ${provider}`);
        return { modes: [] };
      },
    },
    workspaces: {
      async open(cwd: string) { return workspaceHandle(cwd); },
      // 镜像会话用 create 建后台 workspace；同目录再建会得到新的 workspace，与宿主一致。
      async create(options: { workspaceId?: string; source: { path: string }; title?: string; background?: boolean }) {
        const cwd = options.source.path;
        const id = options.workspaceId ?? `wks_${created.length + 1}`;
        if (created.some((entry) => entry.id === id)) throw new Error("workspace already exists");
        if (options.title) titles.set(cwd, options.title);
        created.push({ id, workspaceDirectory: cwd, background: options.background ?? false });
        return workspaceHandle(cwd, id);
      },
      async list() { return { requestId: "list", entries: [...created], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }; },
      ref(workspace: string | { id: string }) {
        const id = typeof workspace === "string" ? workspace : workspace.id;
        const entry = created.find((candidate) => candidate.id === id);
        return workspaceHandle(entry?.workspaceDirectory ?? "", id);
      },
    },
    agents: {
      ref(id: string) { return records.get(id)?.handle ?? { refresh: async () => null }; },
      async list(options?: { filter?: { statuses?: string[] } }) {
        const statuses = options?.filter?.statuses;
        const entries = [...records.values()].map((record) => ({ agent: record.snapshot() }))
          .filter(({ agent }) => !statuses || statuses.includes(agent.status));
        return { entries, pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
      },
    },
  };
  // SAFETY: 被测服务只读取夹具实现的宿主 API 子集。
  const paseoApi = api as unknown as PaseoApi;

  return {
    api: paseoApi, records, titles, responses, workspaces: created,
    useStaleSnapshotForNewAgents(value: boolean) { staleSnapshotForNewAgents = value; },
    openAgent,
    closeAgent: (agent: PluginHookPayload<"agent.close.after">["agent"]) => agentHook("agent.close.after", agent),
    hook: { addHook(name: string, hook: OpenHook | AgentHook) {
      hooks.set(name, hook);
      return () => { if (hooks.get(name) === hook) hooks.delete(name); };
    } } as unknown as Pick<PluginServerContext, "addHook">,
  };
}

export function watchSessionConnection(hand: ReturnType<typeof createHandProvider>, paseo: PaseoApi, agentId: string) {
  const stop = new AbortController();
  const snapshots: SessionConnectionSnapshot[] = [];
  hand.watchConnection(sessionConnectionWatch.input.parse({ agentId }).agentId, {
    paseo, signal: stop.signal,
    async push(event) { snapshots.push(sessionConnectionWatch.event.parse(event)); },
  });
  const latest = () => snapshots.at(-1);
  return {
    snapshots, latest, close: () => stop.abort(),
    waitFor: (status: SessionConnectionStatus | null) => eventually(() => latest()?.status === status && latest(), `${agentId}: ${status}`),
  };
}

export async function awaitFile(file: string) {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const value = await readFile(file, "utf8").catch(() => "");
    if (value) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for shell output at ${file}`);
}

export async function eventually<T>(value: () => T | undefined | false, context: string): Promise<T> {
  const deadline = Date.now() + 3_000;
  do {
    const result = value();
    if (result) return result;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  assert.fail(`Timed out: ${context}`);
}

