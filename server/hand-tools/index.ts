import { stat } from "node:fs/promises";
import { handTools, type HandToolInput, type HandToolName, type HandToolResult } from "../../shared/hand-tools.ts";
import { mutateFile, readFile } from "./files.ts";
import { HandPaths, hasCode } from "./paths.ts";
import { runPaseo } from "./paseo.ts";
import { globFiles, grepFilesOnHand } from "./search.ts";
import { runShell, type HandShell } from "./shell.ts";
import { viewImages } from "./view.ts";

export interface HandToolOptions {
  readSkill?: (input: HandToolInput<"hand_skill">) => Promise<HandToolResult<"hand_skill">>;
  /** null 表示「完全」级别；否则是「受限」级别下已授权的项目根目录。 */
  roots: string[] | null;
  allowShell: boolean;
  cwd?: string;
  shell?: HandShell;
  // 叠加在插件进程环境上，供 hand_bash 使用。Paseo 经这里传入 PASEO_AGENT_ID 等会话身份，
  // 命令里调用 paseo 时才能认出调用者，例如给子 agent 打上父 agent 标签。
  env?: Readonly<Record<string, string>>;
  signal: AbortSignal;
  onOutput?: (chunk: string) => void;
  /** brain 已缓存的结果标识，来自 tool.call 的 ifNoneMatch；只有 hand_view 用。 */
  ifNoneMatch?: readonly string[];
}

export async function executeHandTool<N extends HandToolName>(name: N, input: unknown, options: HandToolOptions): Promise<HandToolResult<N>>;
export async function executeHandTool(name: string, input: unknown, options: HandToolOptions): Promise<HandToolResult>;
export async function executeHandTool(name: string, input: unknown, options: HandToolOptions): Promise<HandToolResult> {
  try {
    if (name === "hand_bash" && !options.allowShell) throw new Error("Shell execution is disabled by this hand's permissions. Use the file tools or ask the user to enable shell access.");
    const signal = options.signal;
    signal.throwIfAborted();
    const paths = new HandPaths(options.roots);
    const defaultPath = () => {
      const cwd = options.cwd ?? (options.roots === null ? process.cwd() : options.roots[0]);
      if (cwd === undefined) throw new Error("No workspace directory is authorized; ask the user to authorize the workspace.");
      return cwd;
    };
    switch (name) {
      case "hand_skill":
        if (!options.readSkill) throw new Error("No skills are authorized in this session.");
        return await options.readSkill(handTools.hand_skill.input.parse(input));
      case "hand_read":
        return await readFile(handTools[name].input.parse(input), paths, signal);
      case "hand_write":
        return await mutateFile(name, handTools[name].input.parse(input), paths, signal);
      case "hand_edit":
        return await mutateFile(name, handTools[name].input.parse(input), paths, signal);
      case "hand_glob": {
        const args = handTools[name].input.parse(input);
        const target = await paths.authorize(args.path ?? defaultPath());
        if (!(await stat(target)).isDirectory()) throw new Error(`Expected a search directory: ${target}`);
        return await globFiles(args, target, paths, signal);
      }
      case "hand_grep": {
        const args = handTools[name].input.parse(input);
        return await grepFilesOnHand(args, await paths.authorize(args.path ?? defaultPath()), paths, signal);
      }
      case "hand_bash": {
        const args = handTools[name].input.parse(input);
        // roots 只校验命令从哪里开始；启用 shell 就允许命令使用本机用户权限。
        const cwd = await paths.authorize(args.cwd ?? defaultPath());
        if (!(await stat(cwd)).isDirectory()) throw new Error(`Expected a working directory: ${cwd}`);
        return await runShell(args, cwd, options);
      }
      case "hand_paseo": {
        const args = handTools[name].input.parse(input);
        // 受限档也提供：cwd 要授权，CLI 入口反而不能落在任何授权项目内。
        const cwd = await paths.authorize(args.cwd ?? defaultPath());
        if (!(await stat(cwd)).isDirectory()) throw new Error(`Expected a working directory: ${cwd}`);
        return await runPaseo(args, cwd, {
          env: options.env, roots: options.roots, paths, signal, onOutput: options.onOutput,
        });
      }
      case "hand_view":
        // 每个路径由 viewImages 分别经 paths.authorize 检查。
        return await viewImages(handTools[name].input.parse(input), paths, { roots: options.roots, ifNoneMatch: options.ifNoneMatch, signal });
      default:
        throw new Error(`Unknown hand tool: ${name}`);
    }
  } catch (error) {
    let text = error instanceof Error ? error.message : String(error);
    if (options.signal.aborted) text = "Hand tool cancelled.";
    else if (hasCode(error, "ENOENT", "ENOTDIR")) text += "\nCheck the absolute path and ensure its parent directory exists on the hand.";
    return { text, isError: true };
  }
}
