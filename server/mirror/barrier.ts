import type { HandToolName, HandToolResult } from "../../shared/hand-tools.ts";
import type { MirrorCreate, MirrorIdentity, MirrorSummary } from "../../shared/mirror.ts";
import type { RemoteAgentPlatform, RemoteAgentPort } from "../../shared/remote-agent.ts";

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

export interface HandSyncBarrier {
  /**
   * createRemoteAgent 里、agent.create 之前。调用前已确认 brain 宣告了 mirror-v1。
   * 依次：核对授权（允许镜像 + 项目授权）→ 拿写锁 → 首次同步完成，返回要放进 agent.create 的镜像字段。
   * 返回 undefined 表示这个版本不支持镜像；失败时抛 formatMirrorError 格式的错误，不降级成远程模式。
   */
  beforeCreate(context: HandSessionContext): Promise<MirrorCreate | undefined>;
  /**
   * sendPrompt 里、agent.prompt 之前，含第一轮（firstTurn 为 true，此时刚做完首次同步）。
   * 会话运行中追加消息时 running 为 true，按设计跳过同步。
   * 返回 prependText 时放在这次提示正文前面，例如上一轮写回冲突的说明。
   */
  beforePrompt(context: HandSessionContext & {
    agentId: string; mirror: MirrorIdentity; firstTurn: boolean; running: boolean;
  }): Promise<{ prependText?: string } | undefined>;
  /**
   * brain 报告一轮结束（completed、failed、canceled）后、交给 hand 的界面之前：先写回，再报告结束。
   * 返回 error 时这一轮以 failed 报告，文案应写明「模型已经完成，不要重跑，先处理写回」。
   * 抛错表示没能处理（例如断线）：这个事件不交给界面，事件流按原有逻辑等待重连，重放时会再次调用。
   */
  beforeTurnEnd(context: HandSessionContext & {
    agentId: string; mirror: MirrorIdentity; turnId: string; state: "completed" | "failed" | "canceled";
  }): Promise<{ error?: { message: string; code?: string } } | undefined>;
}

/** brain 端放置镜像会话所需的信息，来自 agent.create 或 owner 元数据。 */
export interface BrainMirrorOwner {
  deviceId: string;
  handCwd: string;
  handPlatform: RemoteAgentPlatform;
  mirror: MirrorIdentity;
  /** 只有 agent.create 时有；之后需要时由实现自己从镜像目录外的元数据读取。 */
  summary?: MirrorSummary;
}

export interface BrainSyncBarrier {
  /**
   * 镜像会话在 brain 上的工作目录（mirrors/... 下，与远程模式的 workspaces/... 分开），以及放进 system prompt
   * 的项目说明（替代远程模式的「占位目录」说明）。agent.create 和 openHook 都会调用，结果必须确定。
   * 返回 undefined 表示这个版本不支持镜像，agent.create 报 mirror.unsupported。
   */
  placeMirror(owner: BrainMirrorOwner): Promise<{ cwd: string; project: string; context: string } | undefined>;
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
  mirror: MirrorIdentity;
  tool: Extract<HandToolName, "hand_bash" | "hand_paseo">;
  /** 模型给的原始参数，尚未校验。 */
  input: unknown;
  port: RemoteAgentPort;
  signal: AbortSignal;
}

export const noopHandSyncBarrier: HandSyncBarrier = {
  async beforeCreate() { return undefined; },
  async beforePrompt() { return undefined; },
  async beforeTurnEnd() { return undefined; },
};

export const noopBrainSyncBarrier: BrainSyncBarrier = {
  async placeMirror() { return undefined; },
  async beforeHandCommand() { return undefined; },
  async afterHandCommand() { return undefined; },
};
