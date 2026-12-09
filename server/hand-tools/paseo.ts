import { realpath } from "node:fs/promises";
import path from "node:path";
import type { HandToolInput, HandToolOutputs, HandToolResult } from "../../shared/hand-tools.ts";
import { resolvePaseoHome } from "../daemon-location.mjs";
import { STREAM_WINDOW_BYTES } from "../streams.ts";
import { findPathExecutable } from "./executables.ts";
import { absolutePath, hasCode, withinCanonicalRoot, type HandPaths } from "./paths.ts";
import { runCommands } from "./shell.ts";

export interface PaseoCommand {
  /** 规范化后的子命令，例如 "run"、"wait"、"provider ls"。 */
  subcommand: string;
  sync: { pushBefore: boolean; pullAfter: boolean };
  /** CLI 会读的文件或目录；受限档下逐项授权。 */
  paths: string[];
}

// 按 Paseo 0.17.3 的 Commander 定义列举。新选项可能引入新路径或目标，默认拒绝。
const globalOptions = {
  flags: ["--json", "-q", "--quiet", "--no-headers", "--no-color", "-h", "--help", "-v", "--version"],
  values: ["-o", "--format"],
};
const runNoWait = ["--no-wait", "--background", "-d", "--detach"];
const commandOptions = new Map<string, { flags?: string[]; values?: string[] }>([
  ["run", {
    flags: runNoWait,
    values: ["--provider", "--model", "--thinking", "--mode", "--title", "--name", "--cwd", "--image", "--output-schema",
      "--new-workspace", "--workspace", "--worktree", "--worktree-mode", "--worktree-slug", "--new-branch", "--base",
      "--branch", "--pr-number", "--forge", "--env", "--label", "--wait-timeout"],
  }],
  ["send", { flags: ["--no-wait"], values: ["--prompt", "--prompt-file", "--image", "--behavior"] }],
  ["wait", { values: ["--timeout"] }],
  ["logs", { flags: ["-f", "--follow"], values: ["--tail", "--filter", "--since"] }],
  ["inspect", {}],
  ["ls", { flags: ["-a", "--all", "-g", "--global", "--background"], values: ["--label", "--thinking"] }],
]);
const providerOptions = new Map<string, { flags?: string[] }>([
  ["ls", {}],
  ["models", { flags: ["--thinking"] }],
]);

const daemonSelectors = new Set(["--host", "--home"]);
const printOnly = new Set(["-h", "--help", "-v", "--version"]);
const displayArg = (value: string) => JSON.stringify(value.slice(0, 60));

function parsePaseoArgs(args: readonly string[]) {
  if (args.some((arg) => arg.includes("\0"))) throw new Error("Paseo arguments cannot contain NUL characters.");
  const flags = new Set<string>();
  const paths: string[] = [];
  let i = 0;

  function readOption(options: { flags?: string[]; values?: string[] } = {}) {
    const arg = args[i++];
    const equal = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equal < 0 ? arg : arg.slice(0, equal);
    if (daemonSelectors.has(name)) throw new Error(`Paseo option ${name} is not allowed; use the hand's local daemon.`);
    if (globalOptions.values.includes(name) || options.values?.includes(name)) {
      // Commander 的必填值即使以 '-' 开头也会被消费；不能把提示文字误当成选项。
      const value = equal < 0 ? args[i++] : arg.slice(equal + 1);
      if (value === undefined) throw new Error(`Paseo option ${name} requires a value.`);
      flags.add(name);
      if (name === "--cwd" || name === "--image") paths.push(value);
      if (name === "--prompt-file") paths.push(value.trim());
      if (name === "--output-schema" && !value.trimStart().startsWith("{")) paths.push(value.trim());
    } else if (equal < 0 && (globalOptions.flags.includes(name) || options.flags?.includes(name))) {
      flags.add(name);
    } else {
      throw new Error(`Paseo option ${displayArg(name)} is not allowed.`);
    }
  }

  // 允许在子命令前传全局输出选项，但不允许用 -- 改变子命令的解析边界。
  while (args[i]?.startsWith("-")) readOption();
  const root = args[i++] ?? "";
  // 分别匹配原始 argv；CLI 不会把单个字符串拆成两级命令，未知命令可能被当成路径。
  const action = root === "provider" ? args[i++] ?? "" : undefined;
  const subcommand = action === undefined ? root : `${root} ${action}`;
  const options = action === undefined ? commandOptions.get(root) : providerOptions.get(action);
  if (!options) throw new Error(`Paseo subcommand ${displayArg(subcommand)} is not allowed.`);
  while (i < args.length) {
    if (args[i] === "--") break;
    if (args[i].startsWith("-") && args[i] !== "-") readOption(options);
    else i++;
  }
  const onlyPrints = [...flags].some((flag) => printOnly.has(flag));
  const pushBefore = !onlyPrints && (subcommand === "run" || subcommand === "send");
  const pullAfter = !onlyPrints && (subcommand === "wait"
    || (subcommand === "run" && !runNoWait.some((flag) => flags.has(flag)))
    || (subcommand === "send" && !flags.has("--no-wait")));
  return { command: { subcommand, sync: { pushBefore, pullAfter }, paths }, flags };
}

/** 同一份纯解析规则供 hand 执行和 brain 的同步钩子使用。 */
export function classifyPaseoArgs(args: readonly string[]): PaseoCommand {
  return parsePaseoArgs(args).command;
}

export interface PaseoRunOptions {
  /** hand 会话环境，含 PATH 与用于父子会话关联的 PASEO_AGENT_ID。 */
  env?: Readonly<Record<string, string>>;
  /** null 为完全档；受限档只开放 provider/model 查询，且不能执行授权项目里的程序。 */
  roots: readonly string[] | null;
  paths: HandPaths;
  signal: AbortSignal;
  onOutput?: (chunk: string) => void;
}

function localPaseoEnv(sessionEnv: PaseoRunOptions["env"]): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  const env = Object.fromEntries([...Object.entries(process.env), ...Object.entries(sessionEnv ?? {})]
    .map(([key, value]) => [windows ? key.toUpperCase() : key, value]));
  // 选择插件进程自己的 daemon home，不让会话的 PASEO_HOME 或 HOME 改变目标。
  return { ...env, PASEO_HOST: undefined, PASEO_HOME: resolvePaseoHome() };
}

async function paseoExecutable(args: readonly string[], env: NodeJS.ProcessEnv) {
  const windows = process.platform === "win32";
  const executable = await findPathExecutable(windows ? "paseo.exe" : "paseo", env.PATH);
  if (executable) return { executable, args, files: [executable] };
  if (windows) {
    // Windows 的 npm 全局安装把 .cmd 放在 prefix；直接让 Node 执行官方入口，不解析 shim。
    const entry = await findPathExecutable(path.join("node_modules", "@getpaseo", "cli", "bin", "paseo"), env.PATH);
    if (entry) {
      if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
      return { executable: process.execPath, args: [entry, ...args], files: [process.execPath, entry] };
    }
  }
}

async function canonicalProjectRoots(roots: readonly string[]): Promise<string[]> {
  const resolved = await Promise.all(roots.map((root) => realpath(root).catch((error: unknown) => {
    if (!hasCode(error, "ENOENT", "ENOTDIR")) throw new Error("Could not verify the Paseo CLI against authorized projects.");
  })));
  return resolved.filter((root) => root !== undefined);
}

async function isProjectPath(candidate: string, canonical: string, roots: readonly string[]) {
  for (const root of roots) {
    if (await withinCanonicalRoot(root, candidate) || (candidate !== canonical && await withinCanonicalRoot(root, canonical))) return true;
  }
  return false;
}

async function checkPaseoExecutable(files: readonly string[], roots: readonly string[]) {
  for (const file of files) {
    const canonical = await realpath(file).catch(() => {
      throw new Error("Could not verify the Paseo CLI against authorized projects.");
    });
    if (await isProjectPath(file, canonical, roots)) {
      throw new Error("Paseo executable or JavaScript entry point is inside an authorized project. Use a CLI installed outside authorized projects.");
    }
  }
}

async function restrictedPaseoPath(value: string, roots: readonly string[]) {
  const kept: string[] = [];
  for (const entry of value.split(path.delimiter)) {
    let directory: string;
    try {
      // 跟可执行文件查找一样不接受相对项；空项也可能让子进程从工作目录查找程序。
      directory = absolutePath(process.platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry);
    } catch {
      continue;
    }
    // 不保留无法确认真实位置的目录，也拦下指向项目目录的外部符号链接。
    const canonical = await realpath(directory).catch(() => undefined);
    if (canonical && !(await isProjectPath(directory, canonical, roots))) kept.push(entry);
  }
  return kept.join(path.delimiter);
}

type PaseoResult = HandToolResult<"hand_paseo"> & { structured: HandToolOutputs["hand_paseo"] };

function boundPaseoResult(result: PaseoResult): PaseoResult {
  const size = Buffer.byteLength(JSON.stringify({ type: "result", ...result }));
  if (size <= STREAM_WINDOW_BYTES) return result;
  // 输出在正文和 structured 重复；64 KiB 单份即使全被转义也最多约 384 KiB。
  // 只移除副本，保留正文、退出状态和原有截断标记。
  return { ...result, structured: { ...result.structured, output: "", outputInText: true } };
}

/** 直接传 argv；终止 CLI 不会撤销 daemon 已受理的命令。 */
export async function runPaseo(input: HandToolInput<"hand_paseo">, cwd: string, options: PaseoRunOptions): Promise<HandToolResult<"hand_paseo">> {
  const { signal } = options;
  signal.throwIfAborted();
  const { command: { subcommand, paths }, flags } = parsePaseoArgs(input.args);
  if (options.roots !== null) {
    for (const flag of ["--mode", "--env"]) {
      if (flags.has(flag)) throw new Error(`Paseo option ${flag} is not allowed in restricted mode.`);
    }
    for (const target of paths) {
      signal.throwIfAborted();
      await options.paths.authorize(target);
    }
    if (subcommand === "run" || subcommand === "send") {
      throw new Error(`Paseo ${subcommand} is disabled in restricted mode: the target provider's command approvals are not guaranteed.`);
    }
    // 0.17.x 的 ls（含默认列表）和按 ID 查询没有项目授权边界。
    if (subcommand !== "provider ls" && subcommand !== "provider models") {
      throw new Error(`Paseo ${subcommand} is disabled in restricted mode: the CLI cannot scope agent queries to authorized projects.`);
    }
  }

  const missing = "paseo was not found on the hand session's PATH. Install the Paseo CLI or add its directory to PATH.";
  const env = localPaseoEnv(options.env);
  const command = await paseoExecutable(input.args, env);
  signal.throwIfAborted();
  if (!command) throw new Error(missing);
  if (options.roots !== null) {
    const roots = await canonicalProjectRoots(options.roots);
    await checkPaseoExecutable(command.files, roots);
    env.PATH = await restrictedPaseoPath(env.PATH ?? (process.platform === "win32" ? "" : "/usr/bin:/bin"), roots);
    // PATH="" 会被不少程序解释为搜索 cwd，不将「无安全目录」传成空搜索路径。
    if (!env.PATH) throw new Error("No usable PATH directories outside authorized projects for the Paseo CLI.");
  }
  const result = await runCommands([command], cwd, {
    env, signal, onOutput: options.onOutput, timeoutMs: input.timeout_ms, notFound: missing,
  }).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) throw new Error(missing);
    if (hasCode(error, "EACCES", "EPERM", "ENOEXEC")) throw new Error("Could not execute the Paseo CLI on the hand.");
    throw error;
  });
  const { cancelled, timedOut } = result.structured;
  const uncertain = (cancelled || timedOut) && (subcommand === "run" || subcommand === "send");
  return boundPaseoResult({
    ...result,
    text: uncertain ? `${result.text}\nThe daemon may already have accepted the command. Check the agent before retrying.` : result.text,
    structured: { ...result.structured, subcommand },
  });
}
