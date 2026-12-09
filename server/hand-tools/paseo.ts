import type { HandToolInput, HandToolResult } from "../../shared/hand-tools.ts";
import { NotImplementedError } from "../not-implemented.ts";

// hand_paseo：在 hand 本机执行 paseo CLI。L1 实现。

export interface PaseoCommand {
  /** 规范化后的子命令，例如 "run"、"wait"、"provider ls"。 */
  subcommand: string;
  /** 镜像会话里 brain 据此决定同步：查询类都为 false；run、send 先推；wait 后拉。 */
  sync: { pushBefore: boolean; pullAfter: boolean };
}

/**
 * 纯函数，hand 执行前和 brain 的同步钩子都会调用。
 * 只放行白名单里的子命令（v1：run、send、wait、logs、inspect，以及 provider、model 的查询），
 * 拒绝 daemon、plugin、config、permit 等，并拦下 --host、--home 这类把命令转到别的 daemon 的全局参数。
 * 不允许时抛 Error，说明里写清哪个参数不允许。
 */
export function classifyPaseoArgs(args: readonly string[]): PaseoCommand {
  void args;
  throw new NotImplementedError("classifyPaseoArgs");
}

export interface PaseoRunOptions {
  /** hand 会话的环境变量：带 PASEO_AGENT_ID，让子 agent 挂在这个会话下；也用其中的 PATH 找 paseo。 */
  env?: Readonly<Record<string, string>>;
  /** 受限档：run 启动的子 agent 一律用该 provider 的默认 mode，不能指定完全访问。 */
  restricted: boolean;
  signal: AbortSignal;
  onOutput?: (chunk: string) => void;
}

/**
 * 以参数数组执行 paseo（不经 shell），cwd 已通过授权检查（缺省为会话绑定的工作树）。
 * 超时与 hand_bash 相同：默认 120 秒，最长 540 秒；输出上限、取消和进程树回收也与 hand_bash 一致。
 */
export async function runPaseo(input: HandToolInput<"hand_paseo">, cwd: string, options: PaseoRunOptions): Promise<HandToolResult<"hand_paseo">> {
  void input; void cwd; void options;
  throw new NotImplementedError("hand_paseo");
}
