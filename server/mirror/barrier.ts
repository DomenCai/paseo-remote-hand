import type { HandToolName, HandToolResult } from "../../shared/hand-tools.ts";
import type { MirrorCreate, MirrorIdentity, MirrorLease, MirrorSummary } from "../../shared/mirror.ts";
import type { z } from "zod";
import type { MirrorPromptIntent, MirrorPromptRejection, RemoteAgentPlatform, RemoteAgentPort, RemoteTurnEnd, remoteAgentRequests } from "../../shared/remote-agent.ts";
import { mirrorError } from "./errors.ts";

// 镜像会话的同步时机。调用点已经插在真实位置上，只对镜像会话调用，远程会话完全不经过这里：
// - hand：server/provider/index.ts 的 createRemoteAgent（beforeCreate）、sendPrompt（beforePrompt）、
//   事件流里一轮结束的事件交给宿主之前（beforeTurnEnd）。
// - brain：server/brain/index.ts 的 agent.create 与 openHook（placeMirror）、MCP 工具调用外层（beforeHandCommand、afterHandCommand）。
// `agent.turn.before/after` 只是通知，挡不住 agent 开跑，所以不用它们。
// 默认实现见文件末尾：placeMirror、beforeCreate 返回 undefined，调用方据此报「不支持镜像」，其余都不做事。
// L4 提供真正的实现，在 index.server.ts 里传给 createHandProvider 和 createBrainAgentService。

/** hand 端各钩子共有的上下文。 */
export interface HandSessionContext {
  brainId: string;
  /** hand 上 Paseo 的会话 ID。 */
  sessionId: string;
  /** 绑定的 hand 工作树，已 realpath。 */
  cwd: string;
  /** Paseo 打开会话时给的环境变量，只在 hand 本机用。 */
  env: Readonly<Record<string, string>>;
  /** 当前与 brain 的连接。 */
  port: RemoteAgentPort;
  /** 会话关闭、连接断开或用户停止时取消。 */
  signal: AbortSignal;
}

type MirrorSession = HandSessionContext & { agentId: string; mirror: MirrorIdentity };
export type MirrorPromptReceipt = z.output<(typeof remoteAgentRequests)["mirror.prompt"]["output"]> |
  { type: "not_sent"; error: MirrorPromptRejection };
export interface MirrorPromptKey { deviceId: string; agentId: string; clientMessageId: string }

export interface HandSyncBarrier {
  /**
   * createRemoteAgent 里、agent.create 之前。调用前已确认 brain 宣告了 mirror-v1。
   * 依次：核对授权（允许镜像 + 项目授权）→ 拿写锁 → 首次同步完成，返回要放进 agent.create 的镜像字段。
   * 返回 undefined 表示这个版本不支持镜像；失败时抛 formatMirrorError 格式的错误，不降级成远程模式。
   */
  beforeCreate(context: HandSessionContext): Promise<MirrorCreate | undefined>;
  /**
   * mirror.prompt 之前，含第一轮（firstTurn 为 true，此时刚做完首次同步）。
   * start 拿锁/续用并按需拉取；append 沿用租约，turnId 只是 hand 当时观察到的活跃轮次。
   * hand 等已经在做的轮末写回，不等模型轮次结束；宿主按实际受理时刻 steer 或开新轮。
   * 返回前按 clientMessageId 持久化待确认提示。prependText 可附上上一轮冲突说明。
   * 未准备好则抛错或返回 undefined，不能留下待确认意图。
   */
  beforePrompt(context: MirrorSession & {
    clientMessageId: string; firstTurn: boolean; intent: MirrorPromptIntent;
  }): Promise<{ lease: MirrorLease; prependText?: string } | undefined>;
  /** 本地收尾，不因端口断开取消。turn 记待写回；completed 无轮次；not_sent/rejected 关闭意图并保留原因。 */
  afterPrompt(context: Pick<MirrorSession, "brainId" | "sessionId" | "agentId" | "mirror"> & {
    clientMessageId: string; receipt: MirrorPromptReceipt;
  }): Promise<void>;
  /** 初订阅及重连收到 ready 时、允许新提示前：从持久记录补查并同步已结束轮次。
   * 返回已处理的结束事件（含写回失败需改报 failed 的事件）；尚活跃的轮次只保留记录。
   * activeTurnId 只是查询线索，若没有该轮终态证据则保留 pending、不返回结束事件。
   * 只把可重试的错误抛给调用方；不能依赖事件流重放 turn_completed。 */
  recover(context: MirrorSession & { activeTurnId: string | null }): Promise<readonly RemoteTurnEnd[]>;
  /**
   * brain 报告一轮结束（completed、failed、canceled）后、交给 hand 的界面之前：先写回，再报告结束。
   * 返回 error 时这一轮以 failed 报告，文案应写明「模型已经完成，不要重跑，先处理写回」。
   * 写回前先持久化终态。抛出可重试错误时不交付事件；下次由 recover 按记录续接。
   */
  beforeTurnEnd(context: MirrorSession & { ending: RemoteTurnEnd }): Promise<{ error?: { message: string; code?: string } } | undefined>;
}

/** brain 端放置镜像会话所需的信息，来自 agent.create 或 owner 元数据。 */
export interface BrainMirrorOwner {
  deviceId: string;
  handCwd: string;
  handPlatform: RemoteAgentPlatform;
  mirror: MirrorIdentity;
  /** 只有 agent.create 时有；恢复时通过 L3 的 readMirrorInfo 查位置和已提交摘要。 */
  summary?: MirrorSummary;
}

export interface BrainSyncBarrier {
  /**
   * 镜像会话在 brain 上的工作目录（mirrors/... 下，与远程模式的 workspaces/... 分开），以及放进 system prompt
   * 的项目说明（替代远程模式的「占位目录」说明）。agent.create 和 openHook 都会调用，结果必须确定。
   * 返回 undefined 表示这个版本不支持镜像，agent.create 报 mirror.unsupported。
   */
  placeMirror(owner: BrainMirrorOwner): Promise<{ cwd: string; project: string; context: string } | undefined>;
  /** 创建、开新轮和命令前读当前租约；由 mirror.open 更新，不缓存进 owner/MCP lease。 */
  currentLease(context: { deviceId: string; mirror: MirrorIdentity; signal: AbortSignal }): Promise<MirrorLease>;
  /** 只读已确认的拒绝；同一提示重查时返回原错误，不再次受理。 */
  readPromptRejection(key: MirrorPromptKey): Promise<MirrorPromptRejection | undefined>;
  /** 确定未调用宿主发送时，在回执前持久保存。与链路的取消无关；不保存提示内容。 */
  recordPromptRejection(key: MirrorPromptKey, error: MirrorPromptRejection): Promise<void>;
  /**
   * 镜像会话里 hand_bash、hand_paseo 执行之前（brain MCP 的工具调用外层）。按工具和参数决定是否先推：
   * hand_bash 总是推；hand_paseo 用 classifyPaseoArgs 判断。返回 error 时不执行工具，把它作为工具错误交给模型。
   */
  beforeHandCommand(context: BrainCommandContext): Promise<{ error: string } | undefined>;
  /** 工具返回之后（包括失败），按需拉。返回 appendText 时附在工具结果正文后面。不会在取消时调用。 */
  afterHandCommand(context: BrainCommandContext & { result: HandToolResult }): Promise<{ appendText?: string } | undefined>;
}

export interface BrainCommandContext {
  agentId: string;
  deviceId: string;
  /** brain 调用工具时观察到的轮次，用于归集前推文件。 */
  turnId?: string;
  /** 同一次工具执行的前后钩子复用同一份租约；过期时 hand 必须拒绝。 */
  mirror: MirrorLease;
  tool: Extract<HandToolName, "hand_bash" | "hand_paseo">;
  /** 模型给的原始参数，尚未校验。 */
  input: unknown;
  port: RemoteAgentPort;
  signal: AbortSignal;
}

export const noopHandSyncBarrier: HandSyncBarrier = {
  async beforeCreate() { return undefined; },
  async beforePrompt() { return undefined; },
  async afterPrompt() {},
  async recover() { return []; },
  async beforeTurnEnd() { return undefined; },
};

export const noopBrainSyncBarrier: BrainSyncBarrier = {
  async placeMirror() { return undefined; },
  async currentLease() { throw mirrorError("unsupported", "This brain does not support mirror sessions yet."); },
  async readPromptRejection() { return undefined; },
  async recordPromptRejection() { throw mirrorError("unsupported", "Mirror prompt rejection storage is not installed."); },
  async beforeHandCommand() { return undefined; },
  async afterHandCommand() { return undefined; },
};
