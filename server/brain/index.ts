import { createHash, randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { PaseoApi, PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import type { PluginHookPayload, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  HAND_TOOL_NAMES, handTools, handToolSet, LEGACY_HAND_TOOLS,
  type HandToolName, type HandToolResult,
} from "../../shared/hand-tools.ts";
import { MirrorIdentitySchema, SessionModeSchema, mirrorRequests, type MirrorLease, type MirrorSummary } from "../../shared/mirror.ts";
import {
  MCP_CATALOG_TIMEOUT_MS, mcpSummarySchema, skillIndexSchema, type McpCatalogTool, remoteAgentRequests, remoteAgentStreams, remoteToolEvents,
  type MirrorPromptIntent, type RemoteAgentJson, type RemoteAgentPlatform, type RemoteAgentPort,
  type RemoteAgentRequest, type RemoteBrainCatalog, type RemoteBrainThinking,
} from "../../shared/remote-agent.ts";
import { isHandProviderId } from "../../shared/settings.ts";
import { ProtocolError } from "../frames.ts";
import { absolutePath } from "../hand-tools/paths.ts";
import type { BrainSyncBarrier } from "../mirror/barrier.ts";
import { brainMirrorJournal, createBrainSyncBarrier, mirrorOutcome, runHandSync } from "../mirror/brain-barrier.ts";
import { createMirrorRequestHandlers } from "../mirror/sync/index.ts";
import { mirrorError } from "../mirror/sync/errors.ts";
import { errorMessage, remoteRequest, toRemoteJson } from "../remote-agent-stream.ts";
import { catalogDigest } from "../capability-state.ts";
import { unpackProxyResult } from "../mcp-client.ts";
import { ToolResultAssembler } from "../tool-result.ts";
import { createHandMcp, handMcpName, type HandMcpSession } from "./hand-mcp.ts";
import { openMirrorWorkspace, type MirrorProjectClient } from "./mirror-project.ts";
import { mirrorWorkFor } from "./mirror-work.ts";
import { listOwnedSubagents, type BrainSubagentClient } from "./subagents.ts";
import { agentEvents, fetchPage, findPrompt, promptPrefixKey } from "./timeline.ts";
import { createViewCache, type ViewCache } from "./view-cache.ts";

export interface BrainAccess {
  readonly providers: readonly string[];
  readonly allowDeviceModes: boolean;
  readonly maxConcurrentPerDevice: number;
}

const ownerKey = "remote-hand.session";
const toolSetKey = "remote-hand.tools";
const toolSetSchema = z.array(z.enum(HAND_TOOL_NAMES));
const ownerSchema = z.strictObject({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  handCwd: z.string(),
  skills: skillIndexSchema.optional(), mcpCatalog: mcpSummarySchema.optional(),
  handPlatform: z.enum(["darwin", "linux", "win32"]),
  delivery: z.enum(["stdio-system", "stdio-prompt"]).optional(),
  // 模式与身份只在镜像会话写入。读到旧 owner 缺少模式时仍表示远程会话。
  // 缺少 mode 一律视为远程模式，不按新的默认值重新推断。
  mode: SessionModeSchema.optional(),
  mirror: MirrorIdentitySchema.optional(),
}).refine((owner) => (owner.mode === "mirror") === (owner.mirror !== undefined));
type Owner = z.infer<typeof ownerSchema>;

function sessionOf(owner: Owner, metadata: Record<string, unknown> | undefined): HandMcpSession {
  const tools = toolSetSchema.safeParse(metadata?.[toolSetKey]).data ?? LEGACY_HAND_TOOLS;
  return { mode: owner.mode ?? "remote", tools, ...(owner.mirror && { mirror: owner.mirror }) };
}

const sameTools = (left: readonly HandToolName[], right: readonly HandToolName[]) =>
  left.length === right.length && left.every((name, index) => name === right[index]);
type BrainApi = Pick<PaseoApi, "agents" | "config" | "providers" | "workspaces">;

function allowsProvider(access: BrainAccess, id: string) {
  return !isHandProviderId(id) && (access.providers.length === 0 || access.providers.includes(id));
}

function placement(home: string, owner: Owner) {
  const userPath = absolutePath(owner.handCwd, owner.handPlatform);
  const project = (owner.handPlatform === "win32" ? path.win32 : path.posix).basename(userPath) || "workspace";
  const slug = project.replace(/[^\p{L}\p{N}._-]/gu, "-").slice(0, 80) || "workspace";
  const hash = createHash("sha256").update(userPath).digest("hex").slice(0, 24);
  return { project, cwd: path.join(home, "plugin-data", "remote-hand", "workspaces", owner.deviceId, `${slug}-${hash}`) };
}

function projectContext(handCwd: string, platform: RemoteAgentPlatform) {
  return [
    `The project is on the user's hand computer (${platform}). The absolute project path is ${JSON.stringify(handCwd)}.`,
    "Your current working directory on the brain is an empty placeholder. It does not contain the project.",
  ].join("\n");
}

const remoteToolInstructions = (tools: readonly HandToolName[]) => `Use only these tools from the ${handMcpName} MCP server for project file and command operations: ${tools.join(", ")}. ` +
  "Match these tool names even if your provider adds a server prefix or exposes them through a tool runner. Use the hand computer's absolute paths and shell syntax. If the hand disconnects or a tool result is unknown, do not retry a write, edit or command automatically.";

const paseoInstructions = " Local Paseo tools operate on the brain. Use hand_paseo for project delegation on the hand.";
function skillInstructions(skills: Owner["skills"]) {
  if (!skills?.length) return "";
  return "\nThese skills are on the hand. Read them with hand_skill({id}); do not read brain-local paths. Run their CLI commands with hand_bash. For Paseo MCP or CLI use hand_paseo; local Paseo tools operate on the brain.\n" + JSON.stringify(skills);
}

function toolInstructions(mode: HandMcpSession["mode"], tools: readonly HandToolName[]) {
  if (mode === "remote") return remoteToolInstructions(tools) + paseoInstructions;
  return "Use native tools such as Read, Edit, and Grep to read, edit, and search the local mirror. " +
    "Use the hand for git, builds, tests, and project-related Paseo commands. " +
    "Use hand read tools for files outside the mirror or to check the hand version. " +
    `The ${handMcpName} MCP server provides: ${tools.join(", ")}. ` +
    (tools.includes("hand_sync") ? "Use project-relative paths for hand_sync, and hand absolute paths and shell syntax for the other tools. " :
      "Use the hand computer's absolute paths and shell syntax for those tools. ") + "Do not automatically retry commands with unknown results." +
    (tools.includes("hand_sync") ? " Commands do not synchronize files. Use hand_sync to push the paths a command needs and pull the files it produces, including ignored generated text." : "") + paseoInstructions;
}

// 目录、思考档位和新建校验共用同一份读取结果；agent.catalog 不带档位，见 shared/remote-agent.ts。
async function providerEntries(paseo: BrainApi, access: BrainAccess) {
  const snapshot = await paseo.providers.snapshot();
  const allowed = snapshot.entries.filter((entry) =>
    allowsProvider(access, entry.provider) && entry.enabled !== false &&
    (entry.status === "ready" || entry.status === "loading"));
  const results = await Promise.allSettled(allowed.map(async (entry) => {
    // 只等白名单内的 provider。brain 与 hand 同时运行时，不能等待 remote-hand 自己完成发现。
    const [modelList, modeList] = entry.status === "ready"
      ? [entry.models, entry.modes]
      : await Promise.all([
        paseo.providers.listModels(entry.provider).then((reply) => reply.models),
        paseo.providers.listModes(entry.provider).then((reply) => reply.modes),
      ]);
    const models = (modelList ?? []).filter((model) => model.isSelectable !== false).map((m) => {
      const options = (m.thinkingOptions ?? []).map(({ id, label, description }) => ({ id, label, description }));
      const preferred = m.defaultThinkingOptionId ?? m.thinkingOptions?.find(({ isDefault }) => isDefault)?.id;
      return {
        id: m.id, label: m.label, description: m.description, isDefault: m.isDefault,
        contextWindowMaxTokens: m.contextWindowMaxTokens,
        thinking: { options, defaultOptionId: options.find(({ id }) => id === preferred)?.id },
      };
    });
    const modes = (modeList ?? []).map(({ id, label, description, icon, colorTier }) => ({
      id, label, description, icon, colorTier,
    }));
    // brain 配置的默认 mode。未开放 mode 选择时，设备只能看到并使用这一个。
    const defaultMode = modes.find(({ id }) => id === entry.defaultModeId)?.id;
    return {
      id: entry.provider, label: entry.label ?? entry.provider, models, defaultMode,
      modes: access.allowDeviceModes ? modes : modes.filter(({ id }) => id === defaultMode),
    };
  }));
  return results.flatMap((result) =>
    result.status === "fulfilled" && result.value.models.length ? [result.value] : []);
}

async function catalog(paseo: BrainApi, access: BrainAccess): Promise<RemoteBrainCatalog> {
  return { providers: (await providerEntries(paseo, access)).map(({ models, ...provider }) => ({
    ...provider, models: models.map(({ thinking: _, ...model }) => model),
  })) };
}

async function thinking(paseo: BrainApi, access: BrainAccess): Promise<RemoteBrainThinking> {
  return { providers: (await providerEntries(paseo, access)).map(({ id, models }) => ({
    id, models: models.filter(({ thinking }) => thinking.options.length).map(({ id, thinking }) => ({ id, ...thinking })),
  })).filter(({ models }) => models.length) };
}

type PromptInput = z.output<typeof remoteAgentRequests["agent.prompt"]["input"]>;

async function promptTurn(agent: PaseoAgentHandle, input: PromptInput, signal: AbortSignal, admission?: {
  check: () => Promise<void>; dispatch: () => Promise<void>;
}) {
  const head = await fetchPage(agent, { direction: "tail", limit: 1 });
  let cursor = { epoch: head.epoch, seq: head.window.maxSeq };
  signal.throwIfAborted();
  if (admission) {
    await admission.check();
    signal.throwIfAborted();
    // 登记发起发送在宿主调用之前。此后即使本次连接断开，也不能把同一 ID 写成明确拒绝或重发。
    await admission.dispatch();
  }
  await agent.send(input.text, { messageId: input.clientMessageId, images: input.images,
    ...(admission && { activeTurnBehavior: "steer" as const }) });
  if (admission) {
    const row = await findPrompt(agent, input.clientMessageId, signal, cursor);
    if (row) return row.turnId ? { type: "turn" as const, turnId: row.turnId } : { type: "completed" as const };
    throw new Error("Brain accepted the prompt but could not identify its turn; do not resend automatically.");
  }
  for (;;) {
    signal.throwIfAborted();
    const page = await fetchPage(agent, { direction: "after", cursor, limit: 100 });
    const row = page.entries.find(({ item }) =>
      item.type === "user_message" && item.clientMessageId === input.clientMessageId);
    if (row) return row.turnId ? { type: "turn" as const, turnId: row.turnId } : { type: "completed" as const };
    if (!page.hasNewer || !page.endCursor || page.endCursor.seq <= cursor.seq || page.reset) break;
    cursor = page.endCursor;
  }
  throw new Error("Brain accepted the prompt but could not identify its turn; do not resend automatically.");
}

function deviceOf(metadata: Record<string, unknown> | undefined) {
  return ownerSchema.safeParse(metadata?.[ownerKey]).data?.deviceId;
}

// 以宿主的 agent 状态为准，返回启动或运行中的会话：agentId → deviceId。插件重启后也不会漏算。
async function* runningAgents(paseo: BrainApi): AsyncGenerator<PaseoAgent> {
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      filter: { statuses: ["initializing", "running"], includeBackground: true }, page: { limit: 200, cursor },
    });
    for (const { agent } of entries) yield agent;
    cursor = pageInfo.hasMore ? pageInfo.nextCursor ?? undefined : undefined;
  } while (cursor);
}

async function runningSessions(paseo: BrainApi) {
  const running = new Map<string, string>();
  for await (const agent of runningAgents(paseo)) {
    const deviceId = deviceOf(agent.metadata);
    if (deviceId) running.set(agent.id, deviceId);
  }
  return running;
}
export function createBrainAgentService({ paseoHome, cancelAgent, subagents, projects, barrier = createBrainSyncBarrier(paseoHome), viewCache = createViewCache() }: {
  paseoHome: string;
  cancelAgent: (agentId: string) => Promise<void>;
  subagents?: () => Promise<BrainSubagentClient>;
  /** 本机 daemon 的低层项目接口，用于把镜像会话按 hand 工作树归组；缺省时每个镜像会话单独成组。 */
  projects?: () => Promise<MirrorProjectClient>;
  /** 镜像会话的放置和同步钩子，见 server/mirror/barrier.ts。默认使用生产实现；测试可以注入钩子。 */
  barrier?: BrainSyncBarrier;
  viewCache?: ViewCache;
}) {
  if (!path.isAbsolute(paseoHome)) throw new Error("paseoHome must be an absolute brain path.");
  const journal = brainMirrorJournal(paseoHome);

  /** 会话在 brain 上的工作目录和 system prompt 里的项目说明。镜像会话由钩子决定，不支持时返回 undefined。 */
  async function workspaceOf(owner: Owner, summary?: MirrorSummary) {
    if (owner.mode !== "mirror") {
      return { ...placement(paseoHome, owner), context: projectContext(owner.handCwd, owner.handPlatform) };
    }
    const { deviceId, handCwd, handPlatform, mirror } = owner;
    return barrier.placeMirror({ deviceId, handCwd, handPlatform, mirror: mirror!, ...(summary && { summary }) });
  }
  const links = new Map<string, {
    port: RemoteAgentPort; signal: AbortSignal; close: () => void;
    activeTurn(agentId: string): Promise<string | undefined>;
  }>();
  const acceptingPrompts = new Set<string>();
  const activeTools = new Map<string, Set<AbortController>>();
  const stopping = new Set<string>();
  // 同一设备的建会话和发消息排队执行：上一个请求让会话进入运行后，下一个才计数，
  // 所以同时到达的请求不会一起越过并发上限。
  const deviceQueues = new Map<string, Promise<void>>();
  // 设备列表显示的运行中会话。由 turn 钩子增量维护：钩子是异步通知，回头查列表可能读到旧状态。
  // 设备连上时用列表整体校正一次，补上插件重启前已在运行或漏掉的事件。
  const shown = new Map<string, string>();
  const shownListeners = new Set<() => void>();

  function setShown(agentId: string, deviceId: string | undefined) {
    if (shown.get(agentId) === deviceId) return;
    if (deviceId) shown.set(agentId, deviceId);
    else shown.delete(agentId);
    for (const listener of shownListeners) listener();
  }

  async function resyncShown(api: BrainApi) {
    const running = await runningSessions(api);
    for (const agentId of shown.keys()) if (!running.has(agentId)) setShown(agentId, undefined);
    for (const [agentId, deviceId] of running) setShown(agentId, deviceId);
  }

  function queued<T>(deviceId: string, task: () => Promise<T>): Promise<T> {
    const run = (deviceQueues.get(deviceId) ?? Promise.resolve()).then(task);
    const tail = run.then(() => {}, () => {});
    deviceQueues.set(deviceId, tail);
    void tail.then(() => { if (deviceQueues.get(deviceId) === tail) deviceQueues.delete(deviceId); });
    return run;
  }

  const mcp = createHandMcp(async ({ agentId, deviceId, session }, name, input, signal): Promise<HandToolResult> => {
    const link = links.get(deviceId);
    if (!link || link.signal.aborted) return { text: "The hand is disconnected. Wait for it to reconnect.", isError: true };
    const cancelled = { text: "Tool execution cancelled.", isError: true };
    if (signal.aborted || stopping.has(agentId)) return cancelled;
    const stop = new AbortController();
    const calls = activeTools.get(agentId) ?? new Set<AbortController>();
    calls.add(stop);
    activeTools.set(agentId, calls);
    const callSignal = AbortSignal.any([signal, link.signal, stop.signal]);
    const view = name === "hand_view" ? handTools.hand_view.input.safeParse(input).data : undefined;
    try {
      if (name === "hand_sync") {
        if (session.mode !== "mirror" || !session.mirror) return { text: "hand_sync requires a mirror session.", isError: true };
        const sync = handTools.hand_sync.input.safeParse(input);
        if (!sync.success) return { text: sync.error.issues[0].message, isError: true };
        const mirror = await barrier.currentLease({ deviceId, mirror: session.mirror, signal: callSignal });
        const turnId = sync.data.op === "push" ? await link.activeTurn(agentId) : undefined;
        return await runHandSync({ agentId, mirror, port: link.port, signal: callSignal, turnId }, sync.data);
      }
      const known = view ? viewCache.known(deviceId, view) : [];
      const assembler = new ToolResultAssembler({
        inputCount: view?.images.length ?? 0,
        resolve: (etag) => viewCache.get(deviceId, etag),
        onImage: view && ((image) => viewCache.put(deviceId, view, image)),
      });
      let result: HandToolResult | undefined;
      for await (const message of link.port.open(
        "tool.call", toRemoteJson({ agentId, name, input, ...(known.length ? { ifNoneMatch: known } : {}) }), callSignal,
      )) {
        callSignal.throwIfAborted();
        // 继续逐帧消费 hand 的输出；工具结果保留完整的有界正文，图片在 result 之前逐张到达。
        result = assembler.push(remoteToolEvents.parse(message));
        if (result) break;
      }
      if (!result) throw new Error("The hand ended the tool stream without returning a result.");
      return result;
    } catch (error) {
      return signal.aborted || stop.signal.aborted ? cancelled : {
        text: `Tool result is unknown; do not automatically retry a write, edit or command. ${errorMessage(error)}`,
        isError: true,
      };
    } finally {
      calls.delete(stop);
      if (!calls.size) activeTools.delete(agentId);
    }
  }, async ({ agentId, deviceId }, tool, args, signal) => {
    const link = links.get(deviceId);
    const unknown = { content: [{ type: "text" as const, text: "MCP result unknown; do not automatically retry." }], isError: true };
    if (!link || stopping.has(agentId)) return unknown;
    const stop = new AbortController(), calls = activeTools.get(agentId) ?? new Set<AbortController>();
    activeTools.set(agentId, calls); calls.add(stop);
    const callSignal = AbortSignal.any([signal, stop.signal, link.signal]);
    try {
      const assembler = new ToolResultAssembler();
      for await (const message of link.port.open("mcp.call", toRemoteJson({ agentId, tool, arguments: args }), callSignal)) {
        callSignal.throwIfAborted();
        const result = assembler.push(remoteToolEvents.parse(message));
        if (result) return unpackProxyResult(result);
      }
    } catch { /* 有副作用的调用断线后不重放。 */ }
    finally { calls.delete(stop); if (!calls.size) activeTools.delete(agentId); }
    return unknown;
  });

  // 首次目录在宿主创建 agent 前取完。打开钩子只复用本次结果，恢复已有会话时重新向 hand 取目录。
  const creatingCatalogs = new Map<string, McpCatalogTool[]>();
  async function readCatalog(port: RemoteAgentPort, agentId: string, summary: NonNullable<Owner["mcpCatalog"]>, signal: AbortSignal) {
    const catalog: McpCatalogTool[] = [], names = new Set<string>();
    let bytes = 0;
    for await (const message of port.open("mcp.catalog", { agentId, ticket: summary.ticket }, signal)) {
      signal.throwIfAborted();
      for (const tool of remoteAgentStreams["mcp.catalog"].event.parse(message)) {
        bytes += Buffer.byteLength(JSON.stringify(tool));
        if (names.has(tool.name) || names.size >= summary.count || bytes > 16 * 1024 * 1024) throw new Error("Invalid MCP catalog.");
        names.add(tool.name); catalog.push(tool);
      }
    }
    signal.throwIfAborted();
    if (catalog.length && (catalog.length !== summary.count || catalogDigest(catalog) !== summary.digest))
      throw new Error("Incomplete MCP catalog.");
    return catalog;
  }

  async function openHook({ request }: PluginHookPayload<"agent.open.before">): Promise<PluginSessionOpenRequest | undefined> {
    const owner = ownerSchema.safeParse(request.metadata[ownerKey]);
    if (!owner.success || request.purpose !== "interactive" || isHandProviderId(request.provider)) return;
    const workspace = await workspaceOf(owner.data);
    if (!workspace || await realpath(workspace.cwd) !== await realpath(request.cwd)) return;
    const session = sessionOf(owner.data, request.metadata);
    const summary = owner.data.mcpCatalog;
    if (summary) {
      session.catalog = creatingCatalogs.get(request.agentId);
      if (!session.catalog) {
        const link = links.get(owner.data.deviceId);
        if (!link) throw new Error("Reconnect the hand to load this session's MCP tools.");
        session.catalog = await readCatalog(link.port, request.agentId, summary,
          AbortSignal.any([link.signal, AbortSignal.timeout(MCP_CATALOG_TIMEOUT_MS)]));
      }
    }
    const lease = await mcp.issue(request.agentId, owner.data.deviceId, owner.data.delivery ? "stdio" : "http", session);
    return {
      ...request,
      env: { ...request.env, ...lease.env },
      mcpServers: { ...request.mcpServers, [handMcpName]: lease.server },
    };
  }

  function attach({ deviceId, deviceName, paseo, access, port }: {
    deviceId: string; deviceName?: string; paseo: BrainApi | (() => Promise<BrainApi>); access: BrainAccess; port: RemoteAgentPort;
  }) {
    ownerSchema.shape.deviceId.parse(deviceId);
    port.signal.throwIfAborted();
    links.get(deviceId)?.close();
    const lifetime = new AbortController();
    const signal = AbortSignal.any([port.signal, lifetime.signal]);
    const removers: (() => void)[] = [];
    const getPaseo = () => typeof paseo === "function" ? paseo() : paseo;
    const link = { port, signal, close, async activeTurn(id: string) {
      // 宿主快照可确认工具调用时的轮次，避免 hand 尚未收到事件时归到上一轮。
      try { return (await (await getPaseo()).agents.ref(id).refresh())?.agent.activeTurn?.turnId; }
      catch { return undefined; } // 仍可用 hand 已确认的轮次，宿主查询失败不拦截 CAS。
    } };

    function close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      port.signal.removeEventListener("abort", close);
      for (const remove of removers) remove();
      if (links.get(deviceId) === link) links.delete(deviceId);
    }
    links.set(deviceId, link);
    port.signal.addEventListener("abort", close, { once: true });
    void (async () => resyncShown(await getPaseo()))()
      .catch((error) => console.error(`Remote hand could not count running sessions: ${errorMessage(error)}`));

    async function checkConcurrency(api: BrainApi, except?: string) {
      const max = access.maxConcurrentPerDevice;
      const running = await runningSessions(api);
      if ([...running].filter(([agentId, owner]) => owner === deviceId && agentId !== except).length >= max)
        throw new ProtocolError("failure", `This device already has ${max} running session(s) on this brain, the most it allows. Wait for one to finish.`);
    }

    async function owned(agentId: string, callSignal: AbortSignal) {
      callSignal.throwIfAborted();
      const agent = (await getPaseo()).agents.ref(agentId);
      const result = await agent.refresh();
      callSignal.throwIfAborted();
      const state = result?.agent;
      const owner = ownerSchema.safeParse(state?.metadata?.[ownerKey]);
      if (!state || !owner.success || owner.data.deviceId !== deviceId) throw new Error("Remote agent is not owned by this device.");
      return { agent, state, owner: owner.data };
    }

    function handle<M extends RemoteAgentRequest>(method: M, handler: (
      input: z.output<(typeof remoteAgentRequests)[M]["input"]>, signal: AbortSignal,
    ) => Promise<z.input<(typeof remoteAgentRequests)[M]["output"]>>) {
      removers.push(port.handle(method, async (params, incoming) => {
        const callSignal = AbortSignal.any([signal, incoming]);
        callSignal.throwIfAborted();
        const schema = remoteAgentRequests[method];
        const parsed = schema.input.parse(params) as z.output<(typeof remoteAgentRequests)[M]["input"]>;
        return toRemoteJson(schema.output.parse(await handler(parsed, callSignal)));
      }));
    }

    async function assertCurrentLease(requested: MirrorLease, signal: AbortSignal) {
      const mirror = { mirrorId: requested.mirrorId };
      const current = await barrier.currentLease({ deviceId, mirror, signal });
      signal.throwIfAborted();
      if (current.mirrorId !== requested.mirrorId || current.generation !== requested.generation)
        throw mirrorError("stale_generation", "This mirror write lease is no longer current.");
    }

    async function withPromptSlot<T>(agentId: string, task: () => Promise<T>): Promise<T> {
      const promptKey = JSON.stringify([deviceId, agentId]);
      // 同一 clientMessageId 也可能还在受理，不能把并发重入记作提示已被明确拒绝。
      if (acceptingPrompts.has(promptKey)) throw new Error("A prompt is already being accepted for this session.");
      acceptingPrompts.add(promptKey);
      try { return await task(); }
      finally { acceptingPrompts.delete(promptKey); }
    }

    async function acceptPrompt(input: PromptInput, callSignal: AbortSignal, { agent, state, owner }: Awaited<ReturnType<typeof owned>>,
      mirror?: { intent: MirrorPromptIntent; lease: MirrorLease; dispatch: () => Promise<void> },
    ) {
      const { agentId } = input;
      if (Boolean(mirror) !== (owner.mode === "mirror"))
        throw mirrorError("invalid", "This prompt method does not match the session mode.");
      if (!allowsProvider(access, state.provider)) {
        const message = "This brain provider is no longer allowed.";
        throw mirror ? mirrorError("not_authorized", message) : new Error(message);
      }
      if (mirror && owner.mirror?.mirrorId !== mirror.lease.mirrorId)
        throw mirrorError("invalid", "The write lease does not belong to this mirror session.");
      const submit = async () => {
        if (mirror) callSignal.throwIfAborted();
        else await checkConcurrency(await getPaseo(), agentId);
        if (owner.delivery === "stdio-prompt" && !state.lastUserMessageAt) {
          const place = await workspaceOf(owner);
          if (!place) throw mirrorError("unsupported", "This brain does not support mirror sessions yet.");
          const { mode, tools } = sessionOf(owner, state.metadata);
          const prefix = `${place.context}\n${toolInstructions(mode, tools)}${skillInstructions(owner.skills)}\n\nUser request:\n`;
          // 先持久化边界，再让带前缀的消息进入时间线。只保存标识和长度，不复制用户正文。
          await agent.setMetadata({ [promptPrefixKey]: { clientMessageId: input.clientMessageId, length: prefix.length } });
          input = { ...input, text: prefix + input.text };
        }
        return promptTurn(agent, input, callSignal, mirror && {
          async check() {
            // turnId 只是 hand 的观察；恰好跨过轮界时按宿主实际受理的轮次记录。
            const { state: current, owner: binding } = await owned(agentId, callSignal);
            if (binding.mode !== "mirror" || binding.mirror?.mirrorId !== mirror.lease.mirrorId)
              throw mirrorError("invalid", "The write lease does not belong to this mirror session.");
            if (!allowsProvider(access, current.provider)) throw mirrorError("not_authorized", "This brain provider is no longer allowed.");
            if (!current.activeTurn && current.status !== "running" && current.status !== "initializing") await checkConcurrency(await getPaseo(), agentId);
            await assertCurrentLease(mirror.lease, callSignal);
          },
          dispatch: mirror.dispatch,
        });
      };
      return mirror?.intent.type === "append" ? submit() : queued(deviceId, submit);
    }

    try {
      // 只在收到请求后访问镜像存储。
      const handlers = createMirrorRequestHandlers({ paseoHome, deviceId, deviceName, async canArchive(lease, agentId, root, callSignal) {
        const promptKey = JSON.stringify([deviceId, agentId]);
        async function idle() {
          const { state, owner } = await owned(agentId, callSignal);
          return owner.mode === "mirror" && owner.mirror?.mirrorId === lease.mirrorId &&
            !acceptingPrompts.has(promptKey) && !activeTools.has(agentId) && !state.activeTurn &&
            (state.status === "idle" || state.status === "closed") && await realpath(state.cwd) === await realpath(root);
        }
        if (!await idle() || !subagents) return false;
        const native = await listOwnedSubagents(await subagents(), agentId);
        if (native.some(({ status }) => !["completed", "failed", "canceled"].includes(status))) return false;
        return idle();
      } });
      // 一一对应的解析和输出校验仍用和 agent 请求相同的入口。
      for (const method of Object.keys(mirrorRequests) as (keyof typeof mirrorRequests)[]) {
        removers.push(port.handle(method, async (params, incoming) => {
          const callSignal = AbortSignal.any([signal, incoming]);
          callSignal.throwIfAborted();
          const schema = mirrorRequests[method];
          const run = handlers[method] as (input: z.output<typeof schema.input>, signal: AbortSignal) => Promise<unknown>;
          return toRemoteJson(schema.output.parse(await run(schema.input.parse(params), callSignal)));
        }));
      }
      handle("agent.catalog", async () => catalog(await getPaseo(), access));
      handle("agent.thinking", async () => thinking(await getPaseo(), access));
      handle("agent.create", (input, callSignal) => queued(deviceId, async () => {
        callSignal.throwIfAborted();
        const paseo = await getPaseo();
        const provider = (await providerEntries(paseo, access)).find(({ id }) => id === input.provider);
        const model = provider?.models.find(({ id }) => id === input.model);
        if (!provider || !model) throw new Error("The requested provider and model are not available to this device.");
        if (input.thinkingOptionId !== undefined && !model.thinking.options.some(({ id }) => id === input.thinkingOptionId))
          throw new ProtocolError("failure", "The requested thinking level is not available for this model on this brain.");
        // 目录已按 allowDeviceModes 过滤；不在其中的 mode 一律拒绝，不替设备改选。
        if (input.modeId !== undefined && !provider.modes.some(({ id }) => id === input.modeId)) {
          throw new Error(access.allowDeviceModes
            ? "The requested mode is not available on this brain."
            : "This brain only lets paired devices use its default mode.");
        }
        await checkConcurrency(paseo);
        const { config } = await paseo.config.get();
        const base = config.providers[input.provider]?.extends;
        const family = typeof base === "string" ? base : input.provider;
        // 0.17.3 的通用 ACP 不发送 system prompt；内置 Cursor 和 Copilot 也走该实现。
        // Antigravity 的专用插件不属于这一路径，它通过 ACP 扩展发送追加指令。
        const promptPrefix = family === "acp" || family === "cursor" || family === "copilot";
        // 没有默认 mode 时省略，让 provider 自己决定，例如 Grok 和 Pi。
        const modeId = input.modeId ?? provider.defaultMode;
        // 工具集在这里按会话模式确定，之后不变。
        const tools = handToolSet(input.mode ?? "remote");
        const owner = ownerSchema.parse({
          deviceId, handCwd: input.handCwd, handPlatform: input.handPlatform,
          ...(input.skills?.length && { skills: input.skills }), ...(input.mcpCatalog && { mcpCatalog: input.mcpCatalog }),
          ...(family !== "claude" && { delivery: promptPrefix ? "stdio-prompt" : "stdio-system" }),
          ...(input.mirror && { mode: "mirror", mirror: { mirrorId: input.mirror.mirrorId } }),
        });
        if (input.mirror) await assertCurrentLease(input.mirror, callSignal);
        const place = await workspaceOf(owner, input.mirror?.summary);
        if (!place) throw mirrorError("unsupported", "This brain does not support mirror sessions yet.");
        const { cwd, project, context } = place;
        callSignal.throwIfAborted();
        if (!input.mirror) await mkdir(cwd, { recursive: true, mode: 0o700 });
        const workspace = input.mirror
          ? await openMirrorWorkspace({
            workspaces: paseo.workspaces, projects, cwd, project, deviceId, deviceName, mirrorId: input.mirror.mirrorId,
          })
          : await paseo.workspaces.open(cwd);
        if (!input.mirror && workspace.name !== project) await workspace.setTitle(project);
        callSignal.throwIfAborted();
        const agentId = randomUUID();
        const initialCatalog = input.mcpCatalog && await readCatalog(port, agentId, input.mcpCatalog, callSignal);
        if (!allowsProvider(access, input.provider)) throw new Error("This brain provider is no longer allowed.");
        if (input.mirror) await assertCurrentLease(input.mirror, callSignal);
        callSignal.throwIfAborted();
        if (initialCatalog) creatingCatalogs.set(agentId, initialCatalog);
        let agent: PaseoAgentHandle | undefined;
        try {
          agent = await workspace.agents.create({
            agentId, title: input.title, ...(input.mirror && { background: true }), metadata: {
              [ownerKey]: owner, ...(!sameTools(tools, LEGACY_HAND_TOOLS) && { [toolSetKey]: tools }),
            },
            config: {
              provider: `${input.provider}/${input.model}`, modeId, thinkingOptionId: input.thinkingOptionId,
              ...(!promptPrefix && { systemPrompt: `${context}\n${toolInstructions(owner.mode ?? "remote", tools)}${skillInstructions(owner.skills)}` }),
            },
          });
          callSignal.throwIfAborted();
          return { agentId: agent.id, modeId };
        } finally {
          creatingCatalogs.delete(agentId);
          if (callSignal.aborted) {
            // 宿主 create 不接受 AbortSignal；即使打开时报错，也可能已保存了这个 UUID。
            mcp.revoke(agentId);
            const unbound = agent ?? paseo.agents.ref(agentId);
            if (agent || (await unbound.refresh())?.agent.id === agentId) await unbound.archive();
          }
        }
      }));
      handle("agent.prompt", (input, callSignal) => withPromptSlot(input.agentId, async () =>
        acceptPrompt(input, callSignal, await owned(input.agentId, callSignal))));
      handle("mirror.prompt", ({ intent, lease, ...input }, callSignal) => withPromptSlot(input.agentId, async () => {
        const session = await owned(input.agentId, callSignal);
        if (session.owner.mode !== "mirror") throw mirrorError("invalid", "This is not a mirror session.");
        const key = { deviceId, agentId: input.agentId, clientMessageId: input.clientMessageId };
        const accepted = await findPrompt(session.agent, input.clientMessageId, callSignal);
        if (accepted) return accepted.turnId ? { type: "turn", turnId: accepted.turnId } as const : { type: "completed" } as const;
        if (await journal.dispatched(key)) throw mirrorError("busy", "This prompt was already handed to Paseo; its result is not yet observable. Do not resend it.");
        const prior = await barrier.readPromptRejection(key);
        if (prior) return { type: "rejected", error: prior } as const;
        let reserving = false;
        try {
          return await acceptPrompt(input, callSignal, session, { intent, lease, async dispatch() {
            reserving = true;
            await journal.dispatch(key);
          } });
        } catch (error) {
          if (reserving) throw error;
          // 已确定未调用宿主发送：先落盘，再回执。客户端丢了回执也能查到原错误。
          const rejection = { message: error instanceof ProtocolError ? error.message.slice(0, 500) : "The brain rejected the mirror prompt before sending it." };
          await barrier.recordPromptRejection(key, rejection);
          return { type: "rejected", error: rejection } as const;
        }
      }));
      handle("mirror.turn-status", async (input, callSignal) => {
        const { agentId } = input;
        const { owner, agent } = await owned(agentId, callSignal);
        if (owner.mode !== "mirror") throw mirrorError("invalid", "This is not a mirror session.");
        let turnId;
        if ("turnId" in input) {
          turnId = input.turnId;
        } else {
          const { clientMessageId } = input;
          const row = await findPrompt(agent, clientMessageId, callSignal);
          if (!row) {
            const rejection = await barrier.readPromptRejection({ deviceId, agentId, clientMessageId });
            return rejection ? { state: "rejected", error: rejection } : { state: "unobserved" };
          }
          turnId = row.turnId;
          if (!turnId) return { state: "no_turn" };
        }
        const { state } = await owned(agentId, callSignal);
        const outcome = await journal.outcome(deviceId, agentId, turnId);
        if (outcome) return { state: "ended", turnId, outcome };
        if (state.activeTurn?.turnId === turnId) return { state: "active", turnId };
        return "turnId" in input ? { state: "unobserved" } : { state: "ended", turnId };
      });
      handle("agent.cancel", async ({ agentId }, callSignal) => {
        await owned(agentId, callSignal);
        // 0.17.3 停止 Claude 时未必取消已经发出的 MCP 工具请求。
        stopping.add(agentId);
        try {
          for (const tool of activeTools.get(agentId) ?? []) tool.abort();
          await cancelAgent(agentId);
          return {};
        } finally {
          stopping.delete(agentId);
        }
      });
      handle("agent.permission", async ({ agentId, permissionId, response }, callSignal) => {
        const { agent } = await owned(agentId, callSignal);
        await agent.respondToPermission({ requestId: permissionId, response });
        return {};
      });
      removers.push(port.handle("agent.events", async function* (params, incoming): AsyncGenerator<RemoteAgentJson> {
        const input = remoteAgentStreams["agent.events"].input.parse(params);
        const callSignal = AbortSignal.any([signal, incoming]);
        const { agent, owner } = await owned(input.agentId, callSignal);
        const native = owner.mode === "mirror" && subagents ? await subagents() : undefined;
        const mirrorWork = native && mirrorWorkFor(agent, deviceId, journal);
        for await (const event of agentEvents(agent, input, callSignal, owner.delivery === "stdio-prompt", native, mirrorWork)) {
          yield toRemoteJson(remoteAgentStreams["agent.events"].event.parse(toRemoteJson(event)));
        }
      }));
      return close;
    } catch (error) {
      close();
      throw error;
    }
  }

  return {
    attach, handMcpPort: mcp.port,
    async assertMirrorIdle(paseo: BrainApi, deviceId: string, lease: MirrorLease, root: string) {
      const link = links.get(deviceId);
      if (link && !link.signal.aborted) {
        try { await remoteRequest(link.port, "mirror.can-remove", lease, link.signal); }
        catch (error) {
          if (error instanceof ProtocolError && error.code === "invalid")
            throw mirrorError("unsupported", "The connected hand cannot confirm that sync is idle. Update Remote Hand on the hand or disconnect it before removing the local mirror.");
          throw error;
        }
        if (links.get(deviceId) !== link || link.signal.aborted)
          throw mirrorError("busy", "The hand connection changed while checking the mirror. Refresh and try again.");
      }
      const normalize = (dir: string) => process.platform === "win32" ? path.normalize(dir).toLowerCase() : path.normalize(dir);
      const folder = normalize(await realpath(root).catch(() => root));
      for await (const agent of runningAgents(paseo)) {
        const owner = ownerSchema.safeParse(agent.metadata?.[ownerKey]).data;
        const cwd = normalize(await realpath(agent.cwd).catch(() => agent.cwd));
        const rel = path.relative(folder, cwd);
        if ((owner?.deviceId === deviceId && owner.mirror?.mirrorId === lease.mirrorId) ||
          rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)))
          throw mirrorError("busy", "A brain session is still running in this mirror. Stop it before removing the mirror.");
      }
    },
    revokeDevice(deviceId: string) {
      links.get(deviceId)?.close(); // 先取消在途调用，避免缓存清理后又写入。
      viewCache.clear(deviceId);
    },
    async close() {
      for (const link of links.values()) link.close();
      viewCache.clear();
      await mcp.close();
    },
    activeSessions(deviceId: string) {
      return [...shown.values()].filter((owner) => owner === deviceId).length;
    },
    onActiveSessionsChange(listener: () => void) {
      shownListeners.add(listener);
      return () => { shownListeners.delete(listener); };
    },
    registerHook(server: Pick<PluginServerContext, "addHook">) {
      const removers = [
        server.addHook("agent.open.before", openHook),
        server.addHook("agent.close.after", async ({ agent }) => { mcp.revoke(agent.id); setShown(agent.id, undefined); }),
        server.addHook("agent.turn.before", async ({ agent, turnId }) => {
          setShown(agent.id, deviceOf(agent.metadata));
          const owner = ownerSchema.safeParse(agent.metadata?.[ownerKey]).data;
          if (owner?.mode === "mirror" && turnId) await journal.start(owner.deviceId, agent.id, turnId);
        }),
        server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
          setShown(agent.id, undefined);
          const owner = ownerSchema.safeParse(agent.metadata?.[ownerKey]).data;
          const kind = mirrorOutcome.safeParse(outcome?.kind).data;
          if (owner?.mode === "mirror" && turnId && kind) await journal.finish(owner.deviceId, agent.id, turnId, kind);
        }),
        server.addHook("agent.archive.after", async ({ agent }) => { setShown(agent.id, undefined); }),
      ];
      return () => { for (const remove of removers) remove(); };
    },
  };
}
