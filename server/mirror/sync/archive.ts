import { createHash } from "node:crypto";
import type { EntryState } from "../../../shared/mirror.ts";

/** 只投影实际物化在 brain 的路径；hand 的二进制不会进镜像。 */
export function mirrorArchiveDigest(entries: Iterable<readonly [string, EntryState]>): string {
  const rows = [...entries].flatMap(([file, state]) => {
    if (state.type === "text") return [[file, state.type, state.sha256, state.size, state.executable]];
    if (state.type === "symlink") return [[file, state.type, state.target]];
    return [];
  });
  rows.sort(([left], [right]) => String(left) < String(right) ? -1 : String(left) > String(right) ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}
