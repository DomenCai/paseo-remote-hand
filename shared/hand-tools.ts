import { z } from "zod";
import { HandSyncInputSchema, type SessionMode } from "./mirror.ts";

// 共享层只描述协议；绝对路径按 hand 的平台在执行时校验。
const filePath = z.string().min(1).max(32767).describe("Absolute path on the hand machine.");
const line = z.number().int().positive();

// hand_view 的限额。缩放后的单张图分块经流事件传输，见 server/tool-result.ts。
export const HAND_VIEW_LIMITS = {
  maxImages: 8,
  defaultMaxEdge: 1568,
  minEdge: 64,
  maxEdge: 4096,
  maxSourceEdge: 16_384,
  maxPixels: 32_000_000,
  maxSourceBytes: 24 * 1024 * 1024,
  processingMs: 15_000,
  /** 缩放、重新编码后的单张字节上限。 */
  maxImageBytes: 2 * 1024 * 1024,
  /** 一次调用所有图片的合计字节上限。 */
  maxTotalBytes: 8 * 1024 * 1024,
} as const;
export const HAND_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type HandImageMimeType = (typeof HAND_IMAGE_MIME_TYPES)[number];

export const handTools = {
  hand_read: {
    name: "hand_read",
    description: "Read a UTF-8 text file on the hand machine. Returns numbered lines and the SHA-256 of the entire file. Use offset and limit to read sections of a large text file.",
    input: z.strictObject({
      path: filePath,
      offset: line.optional().describe("First line to read, starting at 1."),
      limit: line.optional().describe("Maximum number of lines to return."),
    }),
  },
  hand_write: {
    name: "hand_write",
    description: "Write the complete UTF-8 contents of a file on the hand machine. To overwrite an existing file, call hand_read first and pass its SHA-256 as expectedSha256. Use hand_edit for targeted changes.",
    input: z.strictObject({
      path: filePath,
      content: z.string(),
      expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
    }),
  },
  hand_edit: {
    name: "hand_edit",
    description: "Replace exact text in a file on the hand machine. Read it first, then copy old_string exactly, including whitespace and indentation. The old text must occur exactly once unless replace_all is true.",
    input: z.strictObject({
      path: filePath,
      old_string: z.string().min(1),
      new_string: z.string(),
      replace_all: z.boolean().optional(),
    }),
  },
  hand_glob: {
    name: "hand_glob",
    description: "Find files on the hand machine by a glob such as **/*.ts. The pattern is relative to the search directory and uses forward slashes. Returns matching absolute paths, newest modification time first.",
    input: z.strictObject({
      pattern: z.string().min(1).max(1024),
      path: filePath.optional().describe("Absolute search directory. Defaults to the workspace directory."),
    }),
  },
  hand_grep: {
    name: "hand_grep",
    description: "Search UTF-8 files on the hand machine with a line-based regular expression. Use an RE2 pattern; lookaround and backreferences are unsupported. Optionally filter by a glob such as **/*.ts. Returns matching file paths by default, or use content for numbered lines or count for the number of matching lines per file.",
    input: z.strictObject({
      pattern: z.string().min(1).max(1024),
      path: filePath.optional().describe("Absolute file or directory. Defaults to the workspace directory."),
      glob: z.string().min(1).max(1024).optional(),
      output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
      case_insensitive: z.boolean().optional(),
      context: z.number().int().min(0).max(20).optional().describe("Context lines before and after each match in content mode."),
    }),
  },
  hand_bash: {
    name: "hand_bash",
    description: "Run a shell command on the hand machine when shell access is enabled. Use the hand's shell syntax (PowerShell by default on Windows). Returns combined standard output and error, and the exit code. Prefer the dedicated hand file tools for reading, editing, and searching files.",
    input: z.strictObject({
      command: z.string().min(1).max(8192),
      cwd: filePath.optional().describe("Absolute working directory. Defaults to the workspace directory."),
      timeout_ms: z.number().int().positive().max(540_000).optional().describe("Timeout in milliseconds. Defaults to 120000, maximum 540000."),
      description: z.string().optional().describe("A short description of what the command does."),
    }),
  },
  // 子命令由 hand 按当前权限复核。
  hand_paseo: {
    name: "hand_paseo",
    description: "Run the Paseo CLI against the hand's local daemon. Pass arguments as an array without the leading \"paseo\"; no shell is involved. Full access allows run, send, wait, logs, inspect, archive <id> [--force], ls, provider ls, provider models, permit ls, permit allow <agent> [req_id] [--all] [--input <json>] and permit deny <agent> [req_id] [--all] [--message <msg>] [--interrupt]. Restricted access allows only provider ls and provider models. Agents started here are attached to this session. Pass --provider and --mode to run so the agent can work unattended; if --mode is omitted, the hand uses auto for claude and antigravity and auto-review for codex, otherwise the provider default. A started agent may still stop for approval: wait returns status \"permission\" when it does, and inspect lists PendingPermissions. Review the request, then use permit allow or permit deny instead of waiting again. Use --no-wait to start or send without waiting. If a launch result is lost, look the agent up with ls before starting another. Returns combined output and the exit code.",
    input: z.strictObject({
      args: z.array(z.string().max(65_536)).min(1).max(256)
        .describe("Arguments after \"paseo\", e.g. [\"run\", \"--provider\", \"codex\", \"Review the uncommitted changes\"]."),
      cwd: filePath.optional().describe("Absolute working directory. Defaults to the hand project bound to this session."),
      timeout_ms: z.number().int().positive().max(540_000).optional()
        .describe("Timeout in milliseconds. Defaults to 120000, maximum 540000. For long waits, call wait repeatedly with a shorter --timeout."),
    }),
  },
  // L2 负责这一项的说明文字和参数细节。
  hand_view: {
    name: "hand_view",
    description: `View image files on the hand machine. Images are resized on the hand (longest edge ${HAND_VIEW_LIMITS.defaultMaxEdge} pixels by default) and returned as images, not text. Up to ${HAND_VIEW_LIMITS.maxImages} images per call; to review many images, first view them small, then view selected ones larger or crop a region. Animated images show only the first frame. If no system encoder is available, eligible originals may be returned unchanged.`,
    input: z.strictObject({
      images: z.array(z.strictObject({
        path: filePath,
        crop: z.strictObject({
          x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
          width: z.number().int().positive(), height: z.number().int().positive(),
        }).optional().describe("Region in original image pixels after applying EXIF orientation, before resizing."),
      })).min(1).max(HAND_VIEW_LIMITS.maxImages),
      max_edge: z.number().int().min(HAND_VIEW_LIMITS.minEdge).max(HAND_VIEW_LIMITS.maxEdge).optional()
        .describe(`Longest edge in pixels after resizing. Defaults to ${HAND_VIEW_LIMITS.defaultMaxEdge}.`),
    }),
  },
  hand_skill: {
    name: "hand_skill",
    description: "Read a selected hand skill by its session index id. Omit path for the instructions and package files; pass a relative path to read an attachment.",
    input: z.strictObject({ id: z.string().min(1), path: z.string().min(1).max(32767).optional(), offset: line.optional(), limit: line.optional() }),
  },
  hand_sync: {
    name: "hand_sync",
    description: "Inspect or synchronize the current mirror. status lists changes; diff with one project-relative file shows current -hand/+brain lines. Neither changes files. Pull (hand to brain) or push (brain to hand) stops for conflicts. To resolve a conflict, inspect diff first. Only pull with force:true and one conflicted file explicitly discards the brain version; then edit and push normally. Scoped pull can include ignored generated text. Run an explicit push before a command that needs mirror edits and an explicit pull for command or hand_paseo outputs.",
    input: HandSyncInputSchema,
  },
} as const;

export type HandToolName = keyof typeof handTools;
export const HAND_TOOL_NAMES = Object.keys(handTools) as HandToolName[];
export type HandToolInput<N extends HandToolName> = z.infer<(typeof handTools)[N]["input"]>;
export type HandGrepMatch =
  | { path: string }
  | { path: string; count: number }
  | { path: string; line: number; text: string; match: boolean };

export interface HandToolOutputs {
  hand_skill: HandToolOutputs["hand_read"];
  hand_sync: never;
  hand_read: { sha256: string; totalLines: number; offset: number; nextOffset?: number; binary?: true };
  hand_write: { path: string; sha256: string };
  hand_edit: { path: string; sha256: string; replacements: number };
  hand_glob: { paths: string[]; truncated: boolean };
  hand_grep: { matches: HandGrepMatch[]; truncated: boolean };
  hand_bash: {
    output: string;
    exitCode: number | null;
    signal: string | null;
    truncated: boolean;
    cancelled: boolean;
    timedOut: boolean;
    terminationError?: string;
  };
  hand_paseo: HandToolOutputs["hand_bash"] & {
    /** 实际执行的子命令，例如 run、wait、provider ls。 */
    subcommand: string;
    /** 输出太大而未在 structured 重复；正文仍包含输出。 */
    outputInText?: true;
  };
  hand_view: {
    /** 与输入顺序一一对应。 */
    images: Array<
      | { path: string; etag: string; width: number; height: number; mimeType: HandImageMimeType; notModified?: true; firstFrameOnly?: true }
      | { path: string; error: string }
    >;
  };
}

/** 一张缩放后的图片。data 是原始字节，不是 base64。 */
export interface HandToolImage {
  /** 在 hand_view 原始 images 输入里的位置（从 0 开始）；失败的图片可以跳过。 */
  index: number;
  /** hand 算出的结果标识：原图哈希、尺寸、裁剪、格式和编码器版本共同决定。brain 用它做缓存键。 */
  etag: string;
  mimeType: HandImageMimeType;
  width: number;
  height: number;
  data: Uint8Array;
  /** 放在图片块前面的说明，例如路径和尺寸。 */
  caption?: string;
}

/** hand 判定 brain 已缓存的结果没变，只回标识，由 brain 从缓存里取图。 */
export interface HandToolImageRef {
  index: number;
  etag: string;
  notModified: true;
  caption?: string;
}

export type HandToolResult<N extends HandToolName = HandToolName> = {
  text: string;
  isError: boolean;
  structured?: HandToolOutputs[N];
  /**
   * 只有 hand_view 会产生。hand 端可以含 HandToolImageRef；经 tool.call 传到 brain 后，
   * brain 用缓存把它们换成完整图片，再交给 MCP。
   */
  images?: Array<HandToolImage | HandToolImageRef>;
};

// ---------- 按会话模式确定工具集 ----------

/** 旧会话（owner 元数据里没有工具集）的工具，顺序也决定 system prompt 里的列表。 */
export const LEGACY_HAND_TOOLS: readonly HandToolName[] = ["hand_read", "hand_write", "hand_edit", "hand_glob", "hand_grep", "hand_bash"];

/** 镜像模式不给写工具：否则 agent 可能一边改镜像，一边直接改 hand。 */
const MIRROR_EXCLUDED: ReadonlySet<HandToolName> = new Set(["hand_write", "hand_edit"]);

/**
 * 会话创建时由 brain 调用一次，结果存进 owner 元数据，之后不再变（中途改工具集会让 prompt 缓存失效）。
 * 权限级别不影响工具集：hand_bash 总是注册、受限档调用时报错；hand_paseo、hand_view 受限档也提供。
 * brain 不知道 hand 的权限级别，所以这里也不接收它。
 */
export function handToolSet(mode: SessionMode): HandToolName[] {
  return HAND_TOOL_NAMES.filter((name) => mode === "mirror" ? !MIRROR_EXCLUDED.has(name) : name !== "hand_sync");
}

/** 会在 hand 上执行命令的工具。镜像会话里，brain 在它们前后请 hand 同步。 */
