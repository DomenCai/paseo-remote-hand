import { realpath, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { ProviderConnection, ProviderEvent, ProviderInput, ProviderModel, ProviderMode, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { handToolSet } from "../../shared/hand-tools.ts";
import { formatMirrorError, MIRROR_LIMITS, MirrorIdentitySchema, mirrorStreams, type SessionMode } from "../../shared/mirror.ts";
import {
  MCP_CATALOG_TIMEOUT_MS, remoteAgentRequests, remoteAgentStreams, remoteToolEvents,
  type MirrorPromptIntent, type RemoteAgentCursor, type RemoteAgentEvent, type RemoteAgentJson, type RemoteAgentPlatform, type RemoteAgentPort, type RemoteSubagent,
} from "../../shared/remote-agent.ts";
import type { SessionConnectionSnapshot, SessionConnectionStatus } from "../../shared/session-connection.ts";
import { handProviderId, mirrorProviderId, type BrainStatus } from "../../shared/settings.ts";
import { DirectLinkLost } from "../direct/selected-port.ts";
import { ProtocolError, RequestNotSent } from "../frames.ts";
import { catalogDigest, grantsSchema } from "../capability-state.ts";
import type { HandCapabilities } from "../hand-capabilities.ts";
import { executeHandTool } from "../hand-tools/index.ts";
import { absolutePath, sameCanonicalPath } from "../hand-tools/paths.ts";
import { noopHandSyncBarrier, type HandSessionContext, type HandSyncBarrier, type MirrorPromptReceipt } from "../mirror/barrier.ts";
import type { HandMirrorSessions } from "../mirror/session.ts";
import { errorMessage, RemoteEventQueue, remoteRequest, toRemoteJson } from "../remote-agent-stream.ts";
import { Snapshots } from "../snapshots.ts";
import { STREAM_WINDOW_BYTES } from "../streams.ts";
import { toolResultEvents } from "../tool-result.ts";
import { createSubsessionProjection, subagentProgressKey } from "./subsessions.ts";

export interface HandBrain {
  id: string;
  /** Brain 原名，不带镜像 provider 的标签后缀。 */
  name?: string;
  status?: BrainStatus;
  /** hand 端选中的模型（<provider>/<model>）；null 表示全部。 */
  allowedModels: readonly string[] | null;
  /** 已完成认证、可以收发请求的本代端口。离线时省略。 */
  port?: RemoteAgentPort;
}

export interface HandBrainDirectory {
  listBrains(): readonly HandBrain[];
  /** 列表、设备撤销和可用连接变化时同步通知。 */
  subscribe(listener: () => void): () => void;
  readPolicy(brainId: string): Promise<{ mode: "full" } | { mode: "restricted"; projects: string[] }>;
  /** 原子、幂等地加入新会话的真实项目路径。设备已删除时拒绝。 */
  authorizeProject(brainId: string, cwd: string): Promise<void>;
}

const persistenceSchema = z.strictObject({
  grants: grantsSchema.optional(),
  readSkillVersions: z.record(z.uuid(), z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  brainId: z.string().min(1), agentId: z.string().min(1), cwd: z.string().min(1), model: z.string().min(1), modeId: z.string().min(1).optional(),
  thinkingOptionId: z.string().min(1).optional(),
  // 只有镜像会话写入；远程会话的持久化数据与旧版相同。缺少 mode 一律视为远程模式。
  mode: z.literal("mirror").optional(),
  mirror: MirrorIdentitySchema.optional(),
}).refine(({ mode, mirror }) => (mode === "mirror") === (mirror !== undefined));
type CreateRequest = z.input<(typeof remoteAgentRequests)["agent.create"]["input"]>;
type Session = Omit<z.infer<typeof persistenceSchema>, "agentId" | "mode"> & {
  /** 由注册的 provider 决定：remote-hand-<id> 是 remote，remote-hand-<id>-mirror 是 mirror。 */
  mode: SessionMode;
  /** brain 上的 agent。新会话在第一次发送提示时才创建，之前为空。 */
  agentId?: string;
  /** 尚未创建时，第一次发送提示要用的 agent.create 参数。 */
  create?: CreateRequest;
  id: string;
  /** provider handle 会在重开时变化；日志和面板要用宿主的 agent ID。 */
  handAgentId: string;
  brainLabel: string;
  connectionStatus?: SessionConnectionStatus;
  skillVersions: Map<string, string>;
  pendingCatalog?: string;
  // Paseo 每次打开会话都会给出，只在 hand 本机给 hand_bash 用，不持久化，也不发给 brain。
  env: Readonly<Record<string, string>>;
  lifetime: AbortController;
  emit: (event: ProviderEvent) => void;
  opened?: string;
  history: "replay" | "skip";
  cursor?: RemoteAgentCursor;
  source?: { port: RemoteAgentPort; lifetime: AbortController; ready: boolean; syncing?: Promise<void> };
  /** 只在首次创建到首条提示派发之前有效；派发后停止走 agent.cancel。 */
  firstPrompt?: AbortController;
  localFinalizing?: Promise<void>;
  activeTurn?: string;
  lastAcceptedTurn?: string;
  endedTurns: Set<string>;
  itemRevisions: Map<string, number>;
  subagents?: RemoteSubagent[];
  showSubsessions: boolean;
  subsessions?: ReturnType<typeof createSubsessionProjection>;
  subagentProgressOwner?: PaseoAgentHandle;
  pendingPermissions: Set<string>;
  promptGate?: Promise<void>;
  stopRequests: Set<string>;
  stopping: boolean;
  inFlightMutations: Set<object>;
  mirrorToolCalls: Set<AbortController>;
};

const brainDefaultMode = "remote-hand:brain-default";

const notices = {
  unknown: { id: "remote-hand.unknown", title: "执行结果未知", severity: "warning" as const, description: "连接中断时有命令或文件修改正在执行。请先核对再决定是否重试。" },
  history: { id: "remote-hand.history", title: "部分历史无法接续", severity: "warning" as const },
};

const savedSessionSchema = z.object({ version: z.literal(1), data: persistenceSchema });

async function readSavedSession({ paseo }: PluginSubscriptionContext<SessionConnectionSnapshot>, agentId: string) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.id !== agentId || agent.archivedAt) return null;
  // Paseo 的 agent 快照附带 provider 原样保存的 version/data，不需要唤醒 runtime 或读取宿主存储文件。
  const saved = savedSessionSchema.safeParse(agent.persistence?.metadata?.pluginProviderPersistence);
  if (!saved.success) return null;
  const { brainId } = saved.data.data;
  const mode: SessionMode = saved.data.data.mode ?? "remote";
  const providerId = mode === "mirror" ? mirrorProviderId(brainId) : handProviderId(brainId);
  return agent.provider === providerId ? { brainId } : null;
}

function parseModel(model: string | undefined) {
  const parts = model?.match(/^([^/]+)\/(.+)$/s);
  if (!parts) throw new Error("Select a remote model in <provider>/<model> format.");
  return { provider: parts[1], model: parts[2] };
}

function notice(session: Session, key: keyof typeof notices) {
  session.emit({ type: "session.notice", sessionId: session.id, notice: notices[key] });
}

function emitConfig(session: Session) {
  session.emit({ type: "session.config", sessionId: session.id, config: {
    model: session.model, mode: session.modeId, thinkingOption: session.thinkingOptionId, models: [], modes: [], thinkingOptions: [],
  } });
}

function turn(session: Session, event: Extract<RemoteAgentEvent, { type: "turn" }>) {
  if (session.endedTurns.has(event.turnId)) return;
  if (event.state === "started") {
    if (session.activeTurn === event.turnId) return;
    session.activeTurn = event.turnId;
  } else {
    if (session.activeTurn === event.turnId) session.activeTurn = undefined;
    if (session.lastAcceptedTurn === event.turnId) session.lastAcceptedTurn = undefined;
    session.endedTurns.add(event.turnId);
  }
  if (event.usage) session.emit({ type: "session.usage", sessionId: session.id, turnId: event.turnId, usage: event.usage });
  session.emit({
    type: "session.turn", sessionId: session.id, turnId: event.turnId,
    state: event.state, error: event.error, metrics: event.metrics,
  });
}

function persistenceOf(session: Session): z.input<typeof persistenceSchema> {
  const { brainId, agentId, cwd, model, modeId, thinkingOptionId, mirror } = session;
  return {
    brainId, agentId: agentId!, cwd, model, ...(session.grants && { grants: session.grants }),
    ...(session.skillVersions.size && { readSkillVersions: Object.fromEntries(session.skillVersions) }),
    ...(modeId !== undefined && { modeId }),
    ...(thinkingOptionId !== undefined && { thinkingOptionId }),
    ...(session.mode === "mirror" && { mode: "mirror" as const, mirror }),
  };
}

async function requestMirrorPrompt(port: RemoteAgentPort, params: z.input<(typeof remoteAgentRequests)["mirror.prompt"]["input"]>, signal: AbortSignal): Promise<MirrorPromptReceipt> {
  const schema = remoteAgentRequests["mirror.prompt"];
  const notSent = (message: string): MirrorPromptReceipt => ({ type: "not_sent", error: { message } });
  if (signal.aborted) return notSent("连接已中断，镜像提示未发送。");
  let payload: RemoteAgentJson;
  try { payload = toRemoteJson(schema.input.parse(params)); }
  catch { return notSent("镜像提示参数无效，未发送。"); }
  try {
    return schema.output.parse(await port.request("mirror.prompt", payload, signal, { timeoutMs: MIRROR_LIMITS.requestTimeoutMs }));
  } catch (error) {
    if (!(error instanceof RequestNotSent)) throw error;
    return notSent(error.code === "limit" ? "镜像提示超过协议单帧上限，未发送。" : error.message);
  }
}

export function createHandProvider(directory: HandBrainDirectory, { mirrors, barrier = mirrors?.barrier ?? noopHandSyncBarrier, paseo, capabilities }: {
  /** 镜像会话的同步钩子，见 server/mirror/barrier.ts。缺省时镜像会话在创建时报「不支持」。 */
  capabilities?: HandCapabilities;
  barrier?: HandSyncBarrier;
  mirrors?: HandMirrorSessions;
  paseo?: () => Promise<Pick<PaseoApi, "agents">>;
} = {}) {
  const sessions = new Set<Session>();
  const connections = new Set<ProviderConnection>();
  const bindings = new Map<string, { port: RemoteAgentPort; remove: () => void }>();
  const lifetime = new AbortController();
  let brains = new Map<string, HandBrain>();
  const connectionStates = new Map<string, { owner: Session; snapshot: SessionConnectionSnapshot }>();
  const connectionSnapshots = new Snapshots(() => connectionStates);

  function offlineStatus(brainId: string) {
    const brain = brains.get(brainId);
    // HandService 会重试普通掉线（包括 unverified），但不会重试已移除或撤销的 Brain。
    return brain && brain.status !== "revoked" ? "reconnecting" : "disconnected";
  }

  function setConnectionStatus(session: Session, status: SessionConnectionStatus) {
    // 没有宿主 ID 时不发布，不能把镜像日志用的 sessionId 兜底当作客户端 agentId。
    const agentId = session.env.PASEO_AGENT_ID;
    if (!agentId || session.lifetime.signal.aborted) return;
    const current = connectionStates.get(agentId);
    // 同一个 hand agent 重开后，旧 provider handle 的回调不能覆盖新会话的快照。
    if (session.connectionStatus && current?.owner !== session) return;
    session.connectionStatus = status;
    const brainName = brains.get(session.brainId)?.name ?? session.brainLabel;
    if (current?.owner === session && current.snapshot.status === status && current.snapshot.brainName === brainName) return;
    connectionStates.set(agentId, { owner: session, snapshot: { agentId, brainName, status } });
    connectionSnapshots.changed();
  }

  function suspendedStatus(brainId: string, last?: SessionConnectionStatus | null) {
    const port = bindings.get(brainId)?.port;
    if (!port) return offlineStatus(brainId);
    // 空闲且在线时不打扰；已观察到的异常只有会话流 ready 才解除。
    return last === "connected" ? null : last ?? null;
  }

  function watchConnection(agentId: string, context: PluginSubscriptionContext<SessionConnectionSnapshot>) {
    const empty: SessionConnectionSnapshot = { agentId, brainName: null, status: null };
    let last: SessionConnectionSnapshot | undefined;
    let savedRead: Promise<Awaited<ReturnType<typeof readSavedSession>> | undefined> | undefined;
    connectionSnapshots.watch({ ...context, async push(states) {
      if (context.signal.aborted) return;
      const live = states.get(agentId)?.snapshot;
      let snapshot = live ?? empty;
      if (live) savedRead = undefined;
      else if (!lifetime.signal.aborted) {
        // session.close 也用于空闲回收，不能把 runtime 的退出当作已保存会话的退出。
        const read = savedRead ??= readSavedSession(context, agentId).catch(() => undefined);
        const saved = await read;
        if (read !== savedRead || context.signal.aborted || lifetime.signal.aborted) return;
        if (saved === undefined) {
          // 宿主读取失败不等于会话退出；保留已有状态，下次变化时再读。
          savedRead = undefined;
          if (last) return;
        }
        if (saved) {
          const status = suspendedStatus(saved.brainId, last?.status);
          if (status) snapshot = { agentId, brainName: brains.get(saved.brainId)?.name ?? "Brain", status };
        }
      }
      if (snapshot.status === last?.status && snapshot.brainName === last.brainName) return;
      last = snapshot;
      await context.push(snapshot);
    } });
  }

  function hookContext(session: Session, port: RemoteAgentPort, signal: AbortSignal): HandSessionContext {
    return { brainId: session.brainId, sessionId: session.handAgentId, cwd: session.cwd, env: session.env, port, signal };
  }

  /** 镜像会话：一轮结束的事件交给界面之前先写回。写回有问题时把这一轮改报为 failed。 */
  async function settleTurnEnd(session: Session, port: RemoteAgentPort, event: RemoteAgentEvent, signal: AbortSignal): Promise<RemoteAgentEvent> {
    const { agentId, mirror } = session;
    if (!agentId || !mirror || event.type !== "turn" || event.state === "started" || session.endedTurns.has(event.turnId)) return event;
    const ending = { ...event, state: event.state };
    const outcome = await barrier.beforeTurnEnd({ ...hookContext(session, port, signal), agentId, mirror, ending });
    return outcome?.error ? { ...event, state: "failed", error: outcome.error } : event;
  }

  function ready(session: Session) {
    if (!session.opened) return;
    session.emit({ type: "session.ready", requestId: session.opened, sessionId: session.id });
    session.opened = undefined;
  }

  function closeSession(session: Session) {
    if (session.mode === "mirror") void mirrors?.abandonCreate({ brainId: session.brainId, sessionId: session.handAgentId, cwd: session.cwd })
      .catch(() => console.error("Could not close the initial mirror lease."));
    if (session.grants) capabilities?.closeSession(session.grants.ticket);
    sessions.delete(session);
    session.lifetime.abort();
    session.source?.lifetime.abort();
    const agentId = session.env.PASEO_AGENT_ID;
    if (agentId && connectionStates.get(agentId)?.owner === session) {
      connectionStates.delete(agentId);
      connectionSnapshots.changed();
    }
    for (const requestId of session.stopRequests) {
      session.emit({ type: "request.failed", requestId, error: { message: "The hand session closed before the brain confirmed stop." } });
    }
    session.stopRequests.clear();
  }

  async function flushStops(session: Session) {
    const current = session.source;
    const { agentId } = session;
    if (session.stopping || session.stopRequests.size === 0 || !current?.ready || !agentId) return;
    session.stopping = true;
    try {
      await remoteRequest(current.port, "agent.cancel", { agentId }, current.lifetime.signal);
      if (current.lifetime.signal.aborted) return;
      for (const requestId of session.stopRequests) session.emit({ type: "request.completed", requestId });
      session.stopRequests.clear();
    } catch (error) {
      // 停止可在新连接上再次请求；prompt、权限应答和工具调用不会自动重放。
      if (!current.lifetime.signal.aborted && !current.port.signal.aborted) {
          for (const requestId of session.stopRequests) session.emit({ type: "request.failed", requestId, error: { message: errorMessage(error) } });
        session.stopRequests.clear();
      }
    } finally {
      session.stopping = false;
      if (session.source !== current) void flushStops(session);
    }
  }

  function receive(session: Session, event: RemoteAgentEvent) {
    const sessionId = session.id;
    switch (event.type) {
      case "subagents":
        session.subagents = event.children;
        if (session.source?.ready) session.subsessions?.publishChildren(event.children);
        break;
      case "subagent_timeline":
        session.subsessions?.publishItem(event);
        break;
      case "subagent_checkpoint":
        break;
      case "timeline": {
        const { id } = event.item;
        if (typeof id !== "string") throw new Error("Remote timeline item has no identity.");
        if ((session.itemRevisions.get(id) ?? -1) >= event.revision) break;
        const mapped = ProviderEventSchema.parse({ type: "timeline.item", sessionId, item: event.item, timestamp: event.timestamp });
        session.itemRevisions.set(id, event.revision);
        session.emit(mapped);
        break;
      }
      case "checkpoint":
        session.cursor = event.cursor;
        break;
      case "history_gap":
        notice(session, "history");
        break;
      case "turn":
        turn(session, event);
        break;
      case "permissions": {
        const seen = new Set<string>();
        for (const request of event.requests) {
          const mapped = ProviderEventSchema.parse({ type: "session.permission", sessionId, request });
          if (mapped.type !== "session.permission") continue;
          const id = mapped.request.id;
          seen.add(id);
          if (!session.pendingPermissions.has(id)) session.emit(mapped);
        }
        for (const id of session.pendingPermissions) {
          if (!seen.has(id)) session.emit({ type: "session.permission_resolved", sessionId, permissionId: id });
        }
        session.pendingPermissions = seen;
        break;
      }
      case "ready": {
        // 远程模式保留旧兜底；镜像快照没有指定轮次的终态证据。
        if (session.mode === "remote" && session.activeTurn && session.activeTurn !== event.activeTurnId) {
          turn(session, { type: "turn", turnId: session.activeTurn, state: event.error ? "failed" : "completed", error: event.error, usage: event.usage });
        }
        if (event.activeTurnId) turn(session, { type: "turn", turnId: event.activeTurnId, state: "started" });
        if (session.source) session.source.ready = true;
        setConnectionStatus(session, "connected");
        ready(session);
        if (session.subagents) session.subsessions?.publishChildren(session.subagents);
        void flushStops(session);
        break;
      }
    }
  }

  function drive(session: Session, initialAttach = false) {
    const { agentId } = session;
    if (!agentId) return;
    const port = bindings.get(session.brainId)?.port;
    const previous = session.source;
    if (session.lifetime.signal.aborted) return;
    if (port && previous?.port === port) {
      if (session.connectionStatus) setConnectionStatus(session, session.connectionStatus);
      return;
    }
    if (previous) {
      if (session.inFlightMutations.size) notice(session, "unknown");
      previous.lifetime.abort();
    }
    session.source = undefined;
    if (!port) {
      setConnectionStatus(session, offlineStatus(session.brainId));
      ready(session);
      return;
    }
    const source: NonNullable<Session["source"]> = { port, lifetime: new AbortController(), ready: false };
    session.source = source;
    // 首次正常接入不视为重连，尤其是 promptGate 等首条提示回执时。
    if (!initialAttach) setConnectionStatus(session, "reconnecting");
    const signal = AbortSignal.any([source.lifetime.signal, session.lifetime.signal, port.signal]);
    void (async () => {
      let handlingMirrorEvent = false;
      try {
        if (session.showSubsessions && !session.subsessions) {
          // 持久会话用宿主 agent 的 metadata 保存游标。子任务内容由 Paseo 的原生时间线持久化。
          const owner = session.env.PASEO_AGENT_ID && paseo ? (await paseo()).agents.ref(session.handAgentId) : undefined;
          const saved = owner && !initialAttach ? (await owner.refresh())?.agent.metadata?.[subagentProgressKey] : undefined;
          signal.throwIfAborted();
          session.subagentProgressOwner = owner;
          session.subsessions = createSubsessionProjection({
            brainId: session.brainId, agentId, sessionId: session.id, cwd: session.cwd, emit: session.emit, saved,
            brainLabel: () => brains.get(session.brainId)?.name ?? session.brainLabel,
          });
        }
        for await (const message of port.open("agent.events", toRemoteJson({
          agentId, cursor: session.cursor, history: session.history, childCursors: session.subsessions?.cursors(),
        }), signal)) {
          if (session.promptGate) await session.promptGate;
          signal.throwIfAborted();
          if (session.source !== source) return;
          let event = remoteAgentStreams["agent.events"].event.parse(message);
          if (event.type === "subagent_checkpoint" && session.subsessions?.checkpoint(event)) {
            await session.subagentProgressOwner?.setMetadata({ [subagentProgressKey]: toRemoteJson(session.subsessions.saved()) });
            continue;
          }
          if (session.mode === "mirror" && session.mirror && (event.type === "ready" || (event.type === "turn" && event.state !== "started"))) {
            // 仅等待已经开始的写回（或恢复），不等活跃轮次结束。先交付终态再唤醒等待发送的消息。
            handlingMirrorEvent = true;
            let finish!: () => void;
            source.syncing = new Promise<void>((resolve) => { finish = resolve; });
            try {
              const context = { ...hookContext(session, port, signal), agentId, mirror: session.mirror };
              if (event.type === "ready" || (event.type === "turn" && await mirrors?.needsRecovery(context, event.turnId))) {
                // 后一轮的结束抵达但上一轮的结束漏了：先补查已知提示和终态，不能把旧 pending 当成永久占锁。
                const recovered = await barrier.recover({ ...context, activeTurnId: event.type === "ready" ? event.activeTurnId : null, mirrorWork: event.mirrorWork });
                signal.throwIfAborted();
                for (const ended of recovered) turn(session, ended);
              }
              if (event.type === "turn") {
                event = await settleTurnEnd(session, port, event, signal);
                signal.throwIfAborted();
              }
              receive(session, event);
              handlingMirrorEvent = false;
            } finally {
              source.syncing = undefined;
              finish();
            }
            continue;
          }
          receive(session, event);
        }
        if (!signal.aborted) throw new Error("The brain closed the agent event stream.");
      } catch (error) {
        if (signal.aborted || session.source !== source) return;
        source.ready = false;
        if (handlingMirrorEvent && !(error instanceof DirectLinkLost)) {
          // 可重试的写回错误即使未断开 relay，也重新订阅并按持久记录恢复，不重发 prompt。
          setConnectionStatus(session, "reconnecting");
          try { await delay(1000, undefined, { signal }); } catch { return; }
          if (signal.aborted || session.source !== source) return;
          session.source = undefined;
          source.lifetime.abort();
          drive(session);
          return;
        }
        if (error instanceof DirectLinkLost) {
          // 同一 relay 上的镜像发送可以继续；等本次受理结束再释放它共用的 source。
          if (session.mode === "mirror" && session.promptGate) {
            await session.promptGate;
            if (signal.aborted || session.source !== source) return;
          }
          // 断开的事件流无法保留，从最后的游标新订阅；不重发 prompt 或工具。
          session.source = undefined;
          source.lifetime.abort();
          drive(session);
          return;
        }
        if (session.opened) {
          session.emit({ type: "request.failed", requestId: session.opened, error: { message: errorMessage(error) } });
          closeSession(session);
        } else {
          // 保留本代 source，不在同一个端口上自动重订阅终止的事件流。
          setConnectionStatus(session, "disconnected");
        }
      }
    })();
  }

  async function* callTool(brainId: string, port: RemoteAgentPort, bound: AbortSignal, params: RemoteAgentJson, incoming: AbortSignal) {
    const { agentId, name, input, ifNoneMatch } = remoteAgentStreams["tool.call"].input.parse(params);
    const session = [...sessions].find((candidate) => candidate.brainId === brainId && candidate.agentId === agentId);
    if (!session || bindings.get(brainId)?.port !== port) throw new Error("This tool call does not belong to an open hand session.");
    // 按会话模式复核：镜像会话不接受 hand_write、hand_edit。
    if (name === "hand_sync" || !handToolSet(session.mode).includes(name)) {
      yield toRemoteJson(remoteToolEvents.parse({ type: "result", text: `${name} is not available in this hand session.`, isError: true }));
      return;
    }
    if (session.mode === "mirror" && mirrors && !mirrors.allowed(brainId, session.cwd)) {
      yield toRemoteJson(remoteToolEvents.parse({ type: "result", text: "Mirror project authorization has been revoked.", isError: true }));
      return;
    }
    const policy = await directory.readPolicy(brainId);
    if (session.mode === "mirror" && mirrors && !mirrors.allowed(brainId, session.cwd)) {
      yield toRemoteJson(remoteToolEvents.parse({ type: "result", text: "Mirror project authorization has been revoked.", isError: true }));
      return;
    }
    const released = new AbortController();
    const signal = AbortSignal.any([incoming, port.signal, bound, session.lifetime.signal, released.signal]);
    signal.throwIfAborted();
    if (session.mode === "mirror") session.mirrorToolCalls.add(released);
    const queue = new RemoteEventQueue<RemoteAgentJson>(65_538);
    const operation = {};
    if (name === "hand_write" || name === "hand_edit" || name === "hand_bash" || name === "hand_paseo") session.inFlightMutations.add(operation);
    const finished = executeHandTool(name, input, {
      cwd: session.cwd, roots: policy.mode === "full" ? null : policy.projects,
      readSkill: capabilities && (async args => {
        const before = session.skillVersions.get(args.id);
        const result = await capabilities.skills.read(session.grants?.skills ?? [], session.skillVersions, args, policy.mode === "full", signal);
        if (session.skillVersions.get(args.id) !== before)
          session.emit({ type: "session.persistence", sessionId: session.id, persistence: { version: 1, data: persistenceOf(session) } });
        return result;
      }),
      allowShell: policy.mode === "full", env: session.env, signal, ifNoneMatch,
      onOutput(chunk) { queue.push({ type: "output", chunk }); },
    }).then((result) => {
      // 图片逐张拆成事件，result 最后；没有图片时只有 result，与旧版相同。
      for (const event of toolResultEvents(result)) queue.push(toRemoteJson(remoteToolEvents.parse(event)));
      queue.end();
    }).catch((error: unknown) => queue.end(new Error(errorMessage(error))));
    try {
      yield* queue.read(signal);
    } finally {
      released.abort();
      await finished;
      session.inFlightMutations.delete(operation);
      session.mirrorToolCalls.delete(released);
    }
  }

  async function* syncMirror(brainId: string, port: RemoteAgentPort, bound: AbortSignal, params: RemoteAgentJson, incoming: AbortSignal) {
    const method = mirrorStreams["mirror.sync"];
    const input = method.input.parse(params);
    const session = [...sessions].find((s) => s.brainId === brainId && s.agentId === input.agentId &&
      s.mode === "mirror" && s.mirror?.mirrorId === input.mirrorId);
    const context = session && bindings.get(brainId)?.port === port
      ? { ...hookContext(session, port, AbortSignal.any([incoming, port.signal, bound, session.lifetime.signal])),
        agentId: input.agentId, turnId: input.turnId || session.lastAcceptedTurn || session.activeTurn }
      : undefined;
    const result = context && mirrors ? await mirrors.syncManual(context, input)
      : { isError: true, text: "No matching hand mirror session." };
    yield toRemoteJson(method.event.parse({ type: "manual_result", ...result }));
  }

  function reconcileDirectory() {
    brains = new Map(directory.listBrains().map((brain) => [brain.id, brain]));
    const available = new Map([...brains.values()].flatMap(({ id, port }) =>
      port && !port.signal.aborted ? [[id, port] as const] : []));
    for (const [id, binding] of bindings) {
      if (available.get(id) === binding.port) continue;
      binding.remove();
      bindings.delete(id);
    }
    for (const [id, port] of available) {
      if (bindings.has(id)) continue;
      const binding = new AbortController();
      const remove = port.handle("tool.call", (params, signal) => callTool(id, port, binding.signal, params, signal));
      const mcpOwner = (agentId: string, ticket?: string) => [...sessions].find(s => s.brainId === id &&
        (s.agentId === agentId || (!s.agentId && !!ticket && s.pendingCatalog === ticket)) && !s.lifetime.signal.aborted);
      const full = async (s: Session) => (await directory.readPolicy(id)).mode === "full" &&
        (s.mode !== "mirror" || !mirrors || !!mirrors.allowed(id, s.cwd)) && bindings.get(id)?.port === port;
      const removeCatalog = port.handle("mcp.catalog", async function*(params, incoming) {
        const { agentId, ticket } = remoteAgentStreams["mcp.catalog"].input.parse(params);
        const s = mcpOwner(agentId, ticket);
        if (!s) throw new Error("Unknown hand session.");
        if (!await full(s)) return;
        // 一次流额度发一页；按编码后的 UTF-8 字节计入数组两端和分隔符。
        let page: RemoteAgentJson[] = [], bytes = 2;
        for (const { tool } of s.grants?.routes ?? []) {
          incoming.throwIfAborted(); s.lifetime.signal.throwIfAborted();
          const size = Buffer.byteLength(JSON.stringify(tool));
          if (size + 2 > STREAM_WINDOW_BYTES) throw new Error("MCP tool exceeds the stream event limit.");
          if (bytes + (page.length ? 1 : 0) + size > STREAM_WINDOW_BYTES) {
            yield page;
            page = []; bytes = 2;
          }
          bytes += (page.length ? 1 : 0) + size;
          page.push(tool);
        }
        if (page.length) yield page;
      });
      const removeMcpCall = port.handle("mcp.call", async function*(params, incoming) {
        const { agentId, tool, arguments: args } = remoteAgentStreams["mcp.call"].input.parse(params);
        const s = mcpOwner(agentId);
        if (!s?.grants || !capabilities) {
          yield { type: "result", text: "No MCP tools are authorized for this session.", isError: true }; return;
        }
        const life = AbortSignal.any([s.lifetime.signal, binding.signal, port.signal]);
        const signal = AbortSignal.any([life, incoming]);
        const op = {}; s.inFlightMutations.add(op);
        try {
          for (const e of await capabilities.call(s.grants, tool, args, life, signal, () => full(s))) {
            signal.throwIfAborted(); yield toRemoteJson(e);
          }
        } finally { s.inFlightMutations.delete(op); }
      });
      const removeSync = mirrors && port.handle("mirror.sync", (params, signal) => syncMirror(id, port, binding.signal, params, signal));
      const removeCanRemove = mirrors && port.handle("mirror.can-remove", async (params, incoming) => {
        const signal = AbortSignal.any([binding.signal, incoming]);
        signal.throwIfAborted();
        const lease = remoteAgentRequests["mirror.can-remove"].input.parse(params);
        await mirrors.assertCanRemove(id, lease);
        signal.throwIfAborted();
        return {};
      });
      port.signal.addEventListener("abort", reconcileDirectory, { once: true });
      bindings.set(id, { port, remove: () => {
        binding.abort();
        remove();
          removeCatalog(); removeMcpCall();
        removeSync?.();
        removeCanRemove?.();
        port.signal.removeEventListener("abort", reconcileDirectory);
      } });
    }
    for (const session of sessions) {
      const ticket = session.grants?.ticket;
      if (ticket && session.grants!.routes.length && capabilities) void directory.readPolicy(session.brainId).then(policy => {
        if (policy.mode !== "full" || (session.mode === "mirror" && mirrors && !mirrors.allowed(session.brainId, session.cwd))) capabilities.closeSession(ticket);
      }).catch(() => capabilities.closeSession(ticket));
      if (session.mode === "mirror" && mirrors && !mirrors.allowed(session.brainId, session.cwd)) {
        for (const call of session.mirrorToolCalls) call.abort();
      }
      drive(session);
    }
    connectionSnapshots.changed(); // 已保存但没有 runtime 的会话也随 Brain 状态变化。
    void mirrors?.reconcile(available, lifetime.signal).catch(() => {
      if (!lifetime.signal.aborted) console.error("Could not reconcile Remote Hand mirror authorization.");
    });
  }

  // 各 brain 最近一次目录里每个模型提供的档位。新建时只发送所选模型确实提供的档位。
  const thinkingByModel = new Map<string, Map<string, Set<string>>>();

  async function getCatalog(brainId: string) {
    const brain = directory.listBrains().find(({ id }) => id === brainId);
    const port = brain?.port && !brain.port.signal.aborted ? brain.port : undefined;
    const models: ProviderModel[] = [];
    const modes = new Map<string, ProviderMode>();
    if (brain && port) {
      const [result, levels] = await Promise.all([
        remoteRequest(port, "agent.catalog", {}, lifetime.signal),
        remoteRequest(port, "agent.thinking", {}, lifetime.signal),
      ]);
      for (const provider of result.providers) {
        const thinking = new Map(levels.providers.find(({ id }) => id === provider.id)?.models.map((model) => [model.id, model]));
        let offered = false;
        for (const model of provider.models) {
          const id = `${provider.id}/${model.id}`;
          if (brain.allowedModels && !brain.allowedModels.includes(id)) continue;
          offered = true;
          const level = thinking.get(model.id);
          models.push({
            ...model, id, label: `${provider.label} · ${model.label}`,
            ...(level && { thinkingOptions: level.options, defaultThinkingOptionId: level.defaultOptionId }),
          });
        }
        if (offered) for (const mode of provider.modes) if (!modes.has(mode.id)) modes.set(mode.id, mode);
      }
    }
    thinkingByModel.set(brainId, new Map(models.map(({ id, thinkingOptions }) => [id, new Set(thinkingOptions?.map((option) => option.id))])));
    const defaultModel = models.find(({ isDefault }) => isDefault)?.id ?? models[0]?.id;
    // Paseo 0.17.3 会为整个 provider 自动选一个 mode；代理的默认项把决定留给选中模型所在的 brain。
    const automatic = { id: brainDefaultMode, label: "Use brain default" };
    return {
      models: models.map((model) => ({ ...model, isDefault: model.id === defaultModel })),
      modes: defaultModel ? [automatic, ...modes.values()] : [],
      defaultMode: defaultModel ? brainDefaultMode : undefined,
      defaultModel,
    };
  }

  // Paseo 只在插件启动时读取 provider 列表，所以由调用方在启动时为每个已配对的 brain 各取一个。
  // 镜像模式另注册一个（只在该 brain 开了「允许镜像」时），id 带 -mirror 后缀，label 由调用方决定。
  const registration = (brainId: string, name: string, mode: SessionMode = "remote"): ProviderRegistration => ({
    id: mode === "mirror" ? mirrorProviderId(brainId) : handProviderId(brainId), label: name,
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Remote Hand requires provider protocol version 1.");
      lifetime.signal.throwIfAborted();
      const capabilities = request.capabilities.filter((id) =>
        ["prompt.message", "prompt.image", "permission", "session.persistence", "timeline.plugin"].includes(id) ||
        (mode === "mirror" && ["prompt.steer", "session.subsession"].includes(id)));
      const listeners = new Set<(event: ProviderEvent) => void>();
      const owned = new Map<string, Session>();
      const opening = new Set<string>();
      const connection = new AbortController();
      const signal = AbortSignal.any([connection.signal, lifetime.signal]);
      function emit(event: ProviderEvent) {
        for (const listener of listeners) listener(event);
      }

      const providerConnection: ProviderConnection = {
        version: 1, capabilities,
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async close() {
          if (connection.signal.aborted) return;
          connection.abort();
          for (const session of owned.values()) closeSession(session);
          owned.clear();
          listeners.clear();
          connections.delete(providerConnection);
        },
        async send(input) {
          signal.throwIfAborted();
          if (input.type === "catalog") {
            emit({ type: "catalog", requestId: input.requestId, catalog: await getCatalog(brainId) });
            return;
          }
          if (input.type === "session.open") {
            if ((owned.has(input.sessionId) && !owned.get(input.sessionId)!.lifetime.signal.aborted) || opening.has(input.sessionId)) {
              emit({ type: "request.failed", requestId: input.requestId, error: { message: "Session is already open." } });
              return;
            }
            opening.add(input.sessionId);
            try {
              const cwd = await realpath(absolutePath(input.config.cwd));
              if (!(await stat(cwd)).isDirectory()) throw new Error("Hand workspace must be a directory.");
              let data: Omit<z.infer<typeof persistenceSchema>, "agentId"> & { agentId?: string };
              let create: CreateRequest | undefined;
              if (input.persistence) {
                if (input.persistence.version !== 1) throw new Error("Unrecognized Remote Hand persistence version.");
                data = persistenceSchema.parse(input.persistence.data);
                if (!await sameCanonicalPath(data.cwd, cwd)) throw new Error("This remote session belongs to a different hand workspace.");
                data.cwd = cwd;
                if (data.brainId !== brainId) throw new Error("This remote session belongs to a different brain.");
                if ((data.mode ?? "remote") !== mode) throw new Error("This session belongs to the other Remote Hand provider of this brain.");
                if (!directory.listBrains().some(({ id }) => id === brainId)) throw new Error("This brain is no longer paired.");
              } else {
                const target = parseModel(input.config.model ?? (await getCatalog(brainId)).defaultModel);
                const model = `${target.provider}/${target.model}`;
                const thinkingOptionId = input.config.thinkingOption !== undefined &&
                  thinkingByModel.get(brainId)?.get(model)?.has(input.config.thinkingOption)
                  ? input.config.thinkingOption : undefined;
                const port = bindings.get(brainId)?.port;
                if (!port) throw new Error("Wait for the selected brain to reconnect before creating a session.");
                const handPlatform = z.enum(["darwin", "linux", "win32"]).parse(process.platform) satisfies RemoteAgentPlatform;
                const modeId = input.config.mode === brainDefaultMode ? undefined : input.config.mode;
                // Paseo 在新建界面列命令和选项时也会临时打开会话，随即关闭。brain 上的 agent 和项目授权
                // 都等第一次发送提示再做，否则每次临时打开都会在 brain 上留下一个空会话。
                create = {
                  provider: target.provider, model: target.model, handPlatform, handCwd: cwd,
                  modeId, thinkingOptionId, title: input.config.title,
                };
                data = {
                  brainId, cwd, model,
                  ...(modeId !== undefined && { modeId }),
                  ...(thinkingOptionId !== undefined && { thinkingOptionId }),
                };
              }
              signal.throwIfAborted();
              const session: Session = {
                ...data, mode, create, skillVersions: new Map(Object.entries(data.readSkillVersions ?? {})), id: input.sessionId, handAgentId: input.config.env.PASEO_AGENT_ID || input.sessionId,
                brainLabel: name, env: input.config.env, emit, lifetime: new AbortController(), opened: input.requestId,
                history: input.history, endedTurns: new Set(), itemRevisions: new Map(), pendingPermissions: new Set(),
                showSubsessions: capabilities.includes("session.subsession"),
                stopRequests: new Set(), stopping: false, inFlightMutations: new Set(), mirrorToolCalls: new Set(),
              };
              owned.set(session.id, session);
              sessions.add(session);
              emit({
                type: "session.opened", requestId: input.requestId, sessionId: session.id, cwd,
                capabilities, restoration: "core", title: input.config.title,
                ...(capabilities.includes("session.persistence") && data.agentId && { persistence: { version: 1, data } }),
              });
              emitConfig(session);
              if (session.agentId) drive(session);
              else ready(session);
            } catch (error) {
              emit({ type: "request.failed", requestId: input.requestId, error: { message: errorMessage(error) } });
            } finally {
              opening.delete(input.sessionId);
            }
            return;
          }
          if (!("sessionId" in input)) throw new Error(`Unsupported Remote Hand request: ${input.type}`);
          const session = owned.get(input.sessionId);
          if (!session || session.lifetime.signal.aborted) throw new Error("Unknown Remote Hand session.");
          switch (input.type) {
            case "session.prompt":
              return sendPrompt(session, input.prompt);
            case "session.permission": {
              const { source, agentId } = session;
              if (!source?.ready || !agentId) throw new Error("Wait for the brain to reconnect before answering this permission request.");
              await remoteRequest(source.port, "agent.permission", {
                agentId, permissionId: input.permissionId, response: input.response,
              }, source.lifetime.signal);
              break;
            }
            case "session.interrupt":
              if (session.firstPrompt) {
                session.firstPrompt.abort(new Error(session.mode === "mirror" && !session.agentId ? "镜像首次同步已取消。" : "首条提示已取消，未发送。"));
                emit({ type: "request.completed", requestId: input.requestId });
                break;
              }
              // brain 上还没有 agent，也没有正在创建：没有可停止的轮次。
              if (!session.agentId && !session.promptGate) {
                emit({ type: "request.completed", requestId: input.requestId });
                break;
              }
              session.stopRequests.add(input.requestId);
              void flushStops(session);
              break;
            case "session.close":
              owned.delete(session.id);
              closeSession(session);
              emit({ type: "session.closed", sessionId: session.id });
              emit({ type: "request.completed", requestId: input.requestId });
              break;
            default:
              throw new Error(`Unsupported Remote Hand request: ${input.type}`);
          }
        },
      };
      connections.add(providerConnection);
      return providerConnection;
    },
  });

  /** 第一次发送提示时在 brain 上创建 agent，补交持久化数据并开始订阅它的事件。 */
  async function createRemoteAgent(session: Session, create: CreateRequest, first: AbortSignal) {
    const port = bindings.get(session.brainId)?.port;
    if (!port) throw new Error("等待本机：请在连接恢复后再发送提示。");
    const signal = AbortSignal.any([session.lifetime.signal, port.signal, first]);
    let request = create;
    // 先于镜像登记收集：skill 索引超限等错误发生时，brain 上还没有需要撤销的镜像。
    const grants = capabilities && await capabilities.capture((await directory.readPolicy(session.brainId)).mode === "full");
    if (session.mode === "mirror") {
      // 钩子内核对授权、登记会话并完成首次同步，之后才能创建 agent。
      try {
        const mirror = await barrier.beforeCreate(hookContext(session, port, signal));
        if (!mirror) throw new Error(formatMirrorError("unsupported", "Mirror sessions are not available in this version of Remote Hand."));
        signal.throwIfAborted();
        session.mirror = { mirrorId: mirror.mirrorId };
        request = { ...create, mode: "mirror", mirror };
      } catch (error) {
        await mirrors?.abandonCreate({ brainId: session.brainId, sessionId: session.handAgentId, cwd: session.cwd });
        throw error;
      }
    }
    if (grants) {
      if (grants.skills.length || grants.routes.length) {
        session.grants = grants;
        if (grants.skills.length) request = { ...request, skills: grants.skills.map(({ id, name, description }) => ({ id, name, description })) };
        if (grants.routes.length) {
          session.pendingCatalog = grants.ticket;
          request = { ...request, mcpCatalog: { ticket: grants.ticket, count: grants.routes.length, digest: catalogDigest(grants.routes.map(r => r.tool)) } };
        }
      } else session.grants = undefined;
    }
    const created = await remoteRequest(port, "agent.create", request, signal,
      request.mcpCatalog ? { timeoutMs: MCP_CATALOG_TIMEOUT_MS } :
        session.mode === "mirror" ? { timeoutMs: MIRROR_LIMITS.requestTimeoutMs } : undefined).catch(async (error: unknown) => {
      session.pendingCatalog = undefined;
      if (session.mode === "mirror") await mirrors?.abandonCreate({ brainId: session.brainId, sessionId: session.handAgentId, cwd: session.cwd });
      throw error;
    });
    session.pendingCatalog = undefined;
    session.lifetime.signal.throwIfAborted();
    if (session.mode === "remote" || !mirrors) await directory.authorizeProject(session.brainId, session.cwd);
    session.agentId = created.agentId;
    session.modeId = created.modeId;
    session.create = undefined;
    session.emit({ type: "session.persistence", sessionId: session.id, persistence: { version: 1, data: persistenceOf(session) } });
    emitConfig(session);
    // 事件流的 ready 也被 promptGate 挡住，所以这里不等它，直接用刚建立的连接发送提示。
    drive(session, true);
    if (!session.source) throw new Error("等待本机：请在连接恢复后再发送提示。");
    return { source: session.source, agentId: created.agentId };
  }

  async function sendPrompt(session: Session, prompt: Extract<ProviderInput, { type: "session.prompt" }>["prompt"]) {
    const emit = (result: Extract<ProviderEvent, { type: "session.prompt_result" }>["result"]) => {
      session.emit({ type: "session.prompt_result", sessionId: session.id, clientMessageId: prompt.clientMessageId, result });
    };
    let source = session.source;
    let release: (() => void) | undefined;
    let first: AbortController | undefined;
    let mirrorPromptAttempted = false;
    let receipt: MirrorPromptReceipt | undefined;
    const hostSteerTurn = prompt.delivery === "steer" ? session.activeTurn ?? session.lastAcceptedTurn : undefined;
    function emitReceipt(value: MirrorPromptReceipt) {
      if (value.type === "not_sent" || value.type === "rejected") return emit({ type: "failed", error: value.error });
      if (value.type === "turn") {
        if (!session.endedTurns.has(value.turnId)) session.lastAcceptedTurn = value.turnId;
        // Paseo 的 steer 确认绑定 hand 收到请求时的轮次，否则宿主会停止并重交同一消息。
        // 日志仍记录 brain 实际受理的轮次，新一轮通过事件流单独交付。
        if (hostSteerTurn) return emit({ type: "steer", turnId: hostSteerTurn });
      }
      return emit(value);
    }
    try {
      if (session.mode === "mirror") {
        // 只等当前的写回、本地收尾或已在受理的提交，不排队等待模型轮次结束。
        for (;;) {
          const pending = session.source?.syncing ?? session.localFinalizing ?? session.promptGate;
          if (!pending) break;
          await pending;
          session.lifetime.signal.throwIfAborted();
        }
        source = session.source;
      }
      const existing = session.agentId;
      if (existing && !source?.ready) throw new Error("等待本机：请在连接恢复后再发送提示。");
      if (prompt.input.type !== "message" || (prompt.delivery !== "auto" && session.mode !== "mirror") || prompt.outputSchema !== undefined ||
          prompt.input.content.some(({ type }) => type !== "text" && type !== "image")) {
        throw new Error("Remote Hand currently supports text and image messages.");
      }
      if (session.promptGate) throw new Error("A prompt is already being accepted for this session.");
      // 等 prompt_result 后再交付同一轮的事件，避免很短的 turn 先结束再被宿主标记为运行。
      session.promptGate = new Promise<void>((resolve) => { release = resolve; });
      if (!existing) session.firstPrompt = first = new AbortController();
      const target = existing && source ? { source, agentId: existing } : await createRemoteAgent(session, session.create!, first!.signal);
      first?.signal.throwIfAborted();
      source = target.source;
      const content = prompt.input.content;
      const text = content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      const mirrorPrompt = session.mode === "mirror" && session.mirror && {
        ...hookContext(session, source.port, AbortSignal.any([session.lifetime.signal, source.lifetime.signal, source.port.signal, ...(first ? [first.signal] : [])])),
        agentId: target.agentId, mirror: session.mirror, clientMessageId: prompt.clientMessageId,
      };
      const params = {
        agentId: target.agentId, clientMessageId: prompt.clientMessageId,
        text,
        images: content.flatMap((part) => part.type === "image" ? [{ data: part.data, mimeType: part.mimeType }] : []),
      };
      if (!mirrorPrompt) {
        session.firstPrompt = undefined;
        emit(await remoteRequest(source.port, "agent.prompt", params, source.lifetime.signal));
        return;
      }
      if (await mirrors?.needsRecovery(mirrorPrompt, session.activeTurn ?? session.lastAcceptedTurn)) {
        const recovered = await barrier.recover({ ...mirrorPrompt, activeTurnId: session.activeTurn ?? null });
        mirrorPrompt.signal.throwIfAborted();
        for (const ended of recovered) turn(session, ended);
      }
      const prior = await mirrors?.promptReceipt(mirrorPrompt);
      if (prior) { emitReceipt(prior); return; }
      // turnId 只是 hand 当下的观察；镜像回执以 brain 实际受理的轮次为准。
      const active = session.activeTurn ?? session.lastAcceptedTurn;
      const intent: MirrorPromptIntent = active === undefined ? { type: "start" } : { type: "append", turnId: active };
      const prepared = await barrier.beforePrompt({ ...mirrorPrompt, firstTurn: !existing, intent });
      if (!prepared) throw new Error(formatMirrorError("unsupported", "No mirror write lease was prepared for this prompt."));
      if (prepared.prependText) params.text = `${prepared.prependText}\n\n${text}`;
      session.firstPrompt = undefined;
      if (first?.signal.aborted) {
        // beforePrompt 已登记提示，明确记录未发送，不能把它留成等待 brain 回执。
        receipt = { type: "not_sent", error: { message: errorMessage(first.signal.reason) } };
      } else {
        mirrorPromptAttempted = true;
        receipt = await requestMirrorPrompt(source.port, { ...params, intent, lease: prepared.lease }, mirrorPrompt.signal);
      }
      const finalizer = { ...mirrorPrompt, receipt };
      try { await barrier.afterPrompt(finalizer); }
      catch (error) {
        if (receipt.type !== "not_sent") throw error;
        // 本端确知没有发出：不查 brain、不重发。包括断线时也继续重试这一次本地收尾。
        const retry = retryNotSent(finalizer);
        session.localFinalizing = retry;
        void retry.finally(() => { if (session.localFinalizing === retry) session.localFinalizing = undefined; });
      }
      emitReceipt(receipt);
    } catch (error) {
      if (mirrorPromptAttempted && receipt?.type !== "not_sent" && source && session.source === source && !source.port.signal.aborted) {
        // 没拿到回执或本地记录没能收尾：重订阅按日志补查，不重发。
        session.source = undefined;
        source.lifetime.abort();
        drive(session);
      }
      if (receipt) emitReceipt(receipt);
      else emit({ type: "failed", error: { message: mirrorPromptAttempted || (session.mode === "remote" && source?.port.signal.aborted) ?
        "提示发送结果未知。重连后请先核对时间线。" : errorMessage(error) } });
    } finally {
      if (release) {
        session.firstPrompt = undefined;
        session.promptGate = undefined;
        release();
      }
    }
  }

  async function retryNotSent(context: Parameters<HandSyncBarrier["afterPrompt"]>[0]) {
    let wait = 25;
    while (!lifetime.signal.aborted) {
      try { await barrier.afterPrompt(context); return; }
      catch {
        try { await delay(wait, undefined, { signal: lifetime.signal, ref: false }); } catch { return; }
        wait = Math.min(wait * 2, 1000);
      }
    }
  }

  const unsubscribe = directory.subscribe(reconcileDirectory);
  reconcileDirectory();
  return {
    registration,
    watchConnection,
    async dispose() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      unsubscribe();
      for (const binding of bindings.values()) binding.remove();
      bindings.clear();
      await Promise.all([...connections].map((connection) => connection.close()));
    },
  };
}
