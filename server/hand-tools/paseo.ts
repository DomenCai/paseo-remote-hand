import type { HandToolInput, HandToolResult } from "../../shared/hand-tools.ts";
import { NotImplementedError } from "../not-implemented.ts";
import type { HandPaths } from "./paths.ts";

// hand_paseo：在 hand 本机执行 paseo CLI。L1 实现。

export interface PaseoCommand {
  /** 规范化后的子命令，例如 "run"、"wait"、"provider ls"。 */
  subcommand: string;
  /**
   * 镜像会话里 brain 据此决定同步：查询类都为 false；run、send 先推；wait 后拉。
   * run 默认会等子 agent 跑完（没有 --no-wait），这时也要后拉；send 同理按是否等待判断。
   */
  sync: { pushBefore: boolean; pullAfter: boolean };
  /** 参数里指向 hand 文件的路径（--cwd、--image、--output-schema 等），受限档下执行前逐个授权。 */
  paths: string[];
}

/**
 * 纯函数，hand 执行前和 brain 的同步钩子都会调用。
 * 只放行白名单里的子命令（v1：run、send、wait、logs、inspect、ls、provider ls、provider models），
 * 拒绝 daemon、plugin、config、permit、start、restart 等，并拦下 --host、--home 这类把命令转到别的 daemon 的参数
 * （全局和子命令两级都要拦）。受限档下 --mode 由 runPaseo 拒绝，不替调用方改选。
 * 不允许时抛 Error，说明里写清哪个参数不允许。
 */
export function classifyPaseoArgs(args: readonly string[]): PaseoCommand {
  void args;
  throw new NotImplementedError("classifyPaseoArgs");
}

export interface PaseoRunOptions {
  /** hand 会话的环境变量：带 PASEO_AGENT_ID，让子 agent 挂在这个会话下；也用其中的 PATH 找 paseo。 */
  env?: Readonly<Record<string, string>>;
  /** 受限档：拒绝 --mode，子 agent 一律用 provider 的默认 mode；参数里的路径逐个经 paths 授权。 */
  restricted: boolean;
  /** 本次调用的授权检查器；完全档下放行任意路径。 */
  paths: HandPaths;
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
