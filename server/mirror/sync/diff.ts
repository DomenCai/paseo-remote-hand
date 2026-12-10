import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sameEntryState, type EntryState, type MirrorLease } from "../../../shared/mirror.ts";
import type { RemoteAgentPort } from "../../../shared/remote-agent.ts";
import { mirrorError, mirrorErrorOf } from "./errors.ts";
import { readHandBlob } from "./source.ts";
import { downloadFromBrain } from "./transfer.ts";

const maxSideBytes = 128 * 1024;
const maxDiffChars = 15_000;

function gitDiff(dir: string, hand: boolean, brain: string | undefined, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["--no-pager", "diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
      "--text", "--unified=3", "--", hand ? "hand" : "/dev/null", brain ?? "/dev/null"],
      { cwd: dir, signal, encoding: "utf8", maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, output) => {
        if (signal.aborted) reject(signal.reason);
        else if (error && error.code !== 1) reject(mirrorError("invalid", "Could not generate the text diff with Git."));
        else resolve(output);
      });
  });
}

/** 先验证两侧文本与扫描记录相符，再交给 Git；Git 从不接触工作树或索引。 */
export async function diffMirrorFile(
  cwd: string, port: RemoteAgentPort, lease: MirrorLease, file: string, hand: EntryState | undefined,
  brain: EntryState | undefined, signal: AbortSignal,
): Promise<string> {
  if (!hand || !brain) throw mirrorError("invalid", "This path is outside the observed mirror selection or is not a regular file.");
  if ((hand.type !== "text" && hand.type !== "absent") || (brain.type !== "text" && brain.type !== "absent"))
    throw mirrorError("invalid", "Diff supports regular text files only.");
  if (sameEntryState(hand, brain)) return `No differences between hand and brain for ${JSON.stringify(file)}.`;
  if ((hand.type === "text" && hand.size > maxSideBytes) || (brain.type === "text" && brain.size > maxSideBytes))
    throw mirrorError("limit", "The text diff is limited to 128 KiB per side. Use targeted reads to compare the file.");

  const dir = await mkdtemp(path.join(tmpdir(), "remote-hand-diff-"));
  try {
    if (hand.type === "text") {
      const bytes = await readHandBlob(cwd, file, 0, hand.size + 1, signal);
      if (bytes.length !== hand.size || createHash("sha256").update(bytes).digest("hex") !== hand.sha256)
        throw mirrorError("conflict", "The hand file changed while reading the diff. Run status and try again.");
      await writeFile(path.join(dir, "hand"), bytes, { mode: 0o600, signal });
    }
    const staged = brain.type === "text" ? await downloadFromBrain(port, lease, [{ ...brain, path: file }], dir, signal) : undefined;
    if (staged && !staged.has(file)) throw mirrorError("conflict", "The brain file changed while reading the diff. Run status and try again.");
    const raw = await gitDiff(dir, hand.type === "text", staged?.get(file), signal);
    const hunk = raw.match(/^@@ /m);
    const header = [
      hand.type === "absent" ? "--- /dev/null" : `--- ${JSON.stringify(`hand/${file}`)}`,
      brain.type === "absent" ? "+++ /dev/null" : `+++ ${JSON.stringify(`brain/${file}`)}`,
    ];
    if (hand.type === "text" && brain.type === "text" && hand.executable !== brain.executable)
      header.push(`Executable bit: ${hand.executable} → ${brain.executable}`);
    const text = header.join("\n") + (hunk ? "\n" + raw.slice(hunk.index) : "");
    return text.length > maxDiffChars ? text.slice(0, maxDiffChars) + "\n… diff truncated" : text;
  } catch (error) {
    signal.throwIfAborted();
    if (mirrorErrorOf(error)) throw error;
    throw mirrorError("conflict", "Could not read a stable diff. Run status and try again.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
