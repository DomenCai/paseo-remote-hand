import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import { SKILL_SOURCES, type SkillEntry, type SkillIssue } from "../../shared/hand-capabilities.ts";
import type { Grants } from "../capability-state.ts";
import type { HandToolInput, HandToolResult } from "../../shared/hand-tools.ts";
import type { StateStore } from "../state.ts";
import { decodeText, FileTooLarge, MAX_RESULT_BYTES, readFile, readRegular } from "./files.ts";
import { HandPaths, hasCode } from "./paths.ts";

const skip = new Set([".git", "node_modules", ".paseo-managed-files.json"]);
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const byteLimit = 20 * 1024 * 1024;
async function inventory(root: string, paths: HandPaths, signal: AbortSignal) {
  const files = new Map<string, string>();
  let size = 0,
    hasLinks = false,
    modified = 0;
  async function walk(rel: string) {
    const dir = path.join(root, rel);
    if ((await paths.authorize(dir)) !== dir) throw new Error("Skill directory changed.");
    for (const item of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      signal.throwIfAborted();
      if (skip.has(item.name)) continue;
      const key = rel ? rel + "/" + item.name : item.name;
      if (item.isDirectory()) {
        await walk(key);
        continue;
      }
      if (!item.isFile() && !item.isSymbolicLink()) continue;
      const file = path.join(root, key);
      const meta = await lstat(file);
      modified = Math.max(modified, meta.mtimeMs);
      if (!meta.isFile()) {
        // 不跟随附件链接，也不把含未比较链接的两包当成相同。
        hasLinks = true;
        files.set(key, "link:" + meta.ctimeMs);
        continue;
      }
      size += meta.size;
      files.set(key, "stat:" + meta.size + ":" + meta.ctimeMs);
    }
  }
  await walk("");
  const tooLarge = size > byteLimit || files.size > 2000;
  // 先清点再读，超过预算的包只记录元数据版本，从不按内容与另一份合并。
  if (!tooLarge) {
    let remaining = byteLimit;
    for (const [key, version] of files) {
      if (version.startsWith("link:")) continue;
      const data = (await readRegular(paths, path.join(root, key), signal, remaining)).bytes;
      remaining -= data.length;
      files.set(key, hash(data));
    }
  }
  return { files, hasLinks, version: hash(JSON.stringify([...files])), tooLarge, modified };
}

type Candidate = SkillEntry & { inventory: Awaited<ReturnType<typeof inventory>> };
// skill 索引随 agent.create 发送（单帧 128 KiB），并常驻 brain 的系统说明，所以限制总大小。
export const SKILL_INDEX_MAX_BYTES = 64 * 1024;
// Agent Skills 规范的描述上限。
const MAX_DESCRIPTION = 1024;
const clip = (text: string, limit: number) => (text.length > limit ? text.slice(0, limit - 1) + "…" : text);
const indexBytes = (rows: readonly { id: string; name: string; description: string }[], limit: number) =>
  Buffer.byteLength(JSON.stringify(rows.map(({ id, name, description }) => ({ id, name, description: clip(description, limit) }))));

export class HandSkills {
  rows: SkillEntry[] = [];
  issues: SkillIssue[] = [];
  scannedAt = new Date(0).toISOString();
  private pending?: Promise<void>;
  readonly store: StateStore;
  readonly roots: Record<(typeof SKILL_SOURCES)[number], string>;
  constructor(store: StateStore, home: string, codexHome: string) {
    this.store = store;
    const at = (...p: string[]) => path.join(home, ...p, "skills");
    this.roots = {
      agents: at(".agents"),
      claude: at(".claude"),
      codex: path.join(codexHome, "skills"),
      gemini: at(".gemini", "config"),
      cursor: at(".cursor"),
    };
  }
  scan(signal: AbortSignal) {
    return (this.pending ??= this.discover(signal).finally(() => {
      this.pending = undefined;
    }));
  }
  private async discover(signal: AbortSignal) {
    const issues: SkillIssue[] = [],
      byReal = new Map<string, Candidate>(),
      byHash = new Map<string, Candidate>();
    const ids = { ...this.store.current.capabilities.ids };
    for (const source of SKILL_SOURCES) {
      const parent = this.roots[source];
      const entries = await readdir(parent, { withFileTypes: true }).catch((e: unknown) => {
        if (!hasCode(e, "ENOENT", "ENOTDIR")) throw new Error("Cannot scan the skill directory.");
        return [];
      });
      for (const item of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        signal.throwIfAborted();
        if (!item.isDirectory() && !item.isSymbolicLink()) continue;
        const entry = { path: path.join(parent, item.name), source };
        const root = await realpath(entry.path).catch(() => null);
        if (!root) {
          issues.push({ ...entry, reason: "broken-link" });
          continue;
        }
        const prior = byReal.get(root);
        if (prior) {
          prior.sources.push(entry);
          continue;
        }
        try {
          const paths = new HandPaths([root]);
          const file = path.join(root, "SKILL.md");
          if (
            !(await lstat(file).catch((e: unknown) => {
              if (!hasCode(e, "ENOENT", "ENOTDIR")) throw e;
              return null;
            }))
          )
            continue;
          const bytes = (await readRegular(paths, await paths.authorize(file), signal, 256 * 1024)).bytes;
          const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(decodeText(bytes));
          if (!front) throw new Error();
          const doc = parseDocument(front[1], { logLevel: "silent" });
          if (doc.errors.length) throw new Error();
          const meta = doc.toJS({ maxAliasCount: 32 });
          if (
            typeof meta?.name !== "string" ||
            !meta.name.trim() ||
            typeof meta.description !== "string" ||
            !meta.description.trim()
          ) {
            issues.push({ ...entry, reason: "missing-fields" });
            continue;
          }
          const inv = await inventory(root, paths, signal);
          const managed = !!(await lstat(path.join(root, ".paseo-managed-files.json")).catch(() => null));
          const copy = !inv.tooLarge && !inv.hasLinks && byHash.get(inv.version);
          if (copy) {
            copy.sources.push(entry);
            copy.paseoManaged ||= managed;
            byReal.set(root, copy);
            continue;
          }
          const row: Candidate = {
            id: (ids[root] ??= randomUUID()),
            name: meta.name.trim(),
            description: meta.description.trim(),
            sources: [entry],
            realPath: root,
            modifiedAt: new Date(inv.modified).toISOString(),
            hasScripts: (await stat(path.join(root, "scripts")).catch(() => null))?.isDirectory() ?? false,
            paseoManaged: managed,
            conflict: false,
            selected: false,
            inventory: inv,
          };
          byReal.set(root, row);
          if (!inv.tooLarge && !inv.hasLinks) byHash.set(inv.version, row);
        } catch (e) {
          signal.throwIfAborted();
          issues.push({ ...entry, reason: e instanceof FileTooLarge ? "too-large" : "invalid-frontmatter" });
        }
      }
    }
    const all = [...new Set(byReal.values())],
      selected: string[] = [],
      names = new Set<string>();
    const current = this.store.current.capabilities;
    for (const row of all) {
      const others = all.filter((v) => v !== row && v.name === row.name);
      row.conflict = !!others.length;
      if (row.conflict) {
        const keys = new Set([row, ...others].flatMap((v) => [...v.inventory.files.keys()]));
        row.differingFiles = [...keys]
          .filter((k) => others.some((v) => v.inventory.files.get(k) !== row.inventory.files.get(k)))
          .sort()
          .slice(0, 20);
      }
      if (current.selected.includes(row.id) && !names.has(row.name)) {
        selected.push(row.id);
        names.add(row.name);
        row.selected = true;
      }
    }
    if (JSON.stringify(current.ids) !== JSON.stringify(ids) || JSON.stringify(current.selected) !== JSON.stringify(selected))
      this.store.update((s) => {
        Object.assign(s.capabilities, { ids, selected });
      });
    this.rows = all.map(({ inventory: _, ...row }) => row);
    this.issues = issues;
    this.scannedAt = new Date().toISOString();
  }
  set(selected: string[]) {
    const ids = new Set(selected),
      rows = this.rows.filter((s) => ids.has(s.id));
    if (rows.length !== ids.size || new Set(rows.map((s) => s.name)).size !== rows.length)
      throw new Error("Unknown skill or conflicting skill selection.");
    if (indexBytes(rows, MAX_DESCRIPTION) > SKILL_INDEX_MAX_BYTES)
      throw new Error(`The selected skills' names and descriptions exceed ${SKILL_INDEX_MAX_BYTES / 1024} KiB. Deselect some skills.`);
    this.store.update((s) => {
      s.capabilities.selected = [...ids];
    });
    this.rows = this.rows.map((s) => ({ ...s, selected: ids.has(s.id) }));
  }
  index(): Grants["skills"] {
    const rows = this.rows.filter((s) => s.selected);
    // 勾选时已限制大小；之后 skill 文件变长导致超限时，按最终字节数逐步截短描述，保证 agent.create 不超过单帧上限。
    let limit = MAX_DESCRIPTION;
    while (limit > 1 && indexBytes(rows, limit) > SKILL_INDEX_MAX_BYTES) limit = Math.floor(limit * 0.75);
    if (indexBytes(rows, limit) > SKILL_INDEX_MAX_BYTES)
      throw new Error(`The selected skills' index exceeds ${SKILL_INDEX_MAX_BYTES / 1024} KiB even with shortened descriptions. Deselect some skills in the Skills & MCP settings.`);
    return rows.map(({ id, realPath: root, sources, name, description }) =>
      ({ id, root, entry: sources[0].path, name, description: clip(description, limit) }));
  }
  async read(
    grants: Grants["skills"],
    seen: Map<string, string>,
    input: HandToolInput<"hand_skill">,
    shell: boolean,
    signal: AbortSignal,
  ): Promise<HandToolResult<"hand_skill">> {
    const g = grants.find((v) => v.id === input.id);
    const check = async () => {
      signal.throwIfAborted();
      if (
        !g ||
        this.store.current.capabilities.ids[g.root] !== g.id ||
        (await realpath(g.entry).catch(() => null)) !== g.root ||
        !this.store.current.capabilities.selected.includes(g.id)
      )
        throw new Error("Skill is no longer authorized for this session.");
    };
    await check();
    const root = g!.root,
      paths = new HandPaths([root]);
    try {
      if (
        input.path &&
        (path.win32.isAbsolute(input.path) || /^[a-z]:/i.test(input.path) || input.path.split(/[\\/]/).includes(".."))
      )
        throw new Error();
      const target = await paths.authorize(path.join(root, input.path ?? "SKILL.md"));
      const inv = await inventory(root, paths, signal);
      const previous = seen.get(input.id);
      const warning = previous && previous !== inv.version ? "此 skill 在 hand 上已更新，请重新读取 SKILL.md。\n" : "";
      const result = input.path
        ? await readFile({ ...input, path: target }, paths, signal, MAX_RESULT_BYTES - Buffer.byteLength(warning) - 64)
        : {
            text:
              "Run this skill on the hand. Shell: " +
              (shell ? "available via hand_bash" : "unavailable") +
              ". Use hand_paseo for Paseo.\nBase: " +
              root +
              "\nFiles:\n" +
              [...inv.files.keys()].join("\n") +
              "\n\n" +
              decodeText((await readRegular(paths, target, signal, 256 * 1024)).bytes),
            isError: false,
          };
      await check();
      if (Buffer.byteLength(warning + result.text) > (input.path ? MAX_RESULT_BYTES : 256 * 1024)) throw new Error();
      if (!previous || !input.path) seen.set(input.id, inv.version);
      return {
        ...result,
        text:
          warning +
          (input.path
            ? result.text.replace(
                /\[More lines available; call hand_read with offset (\d+)\.\]$/,
                "[More lines available; call hand_skill with the same id and path, offset $1.]",
              )
            : result.text),
      };
    } catch {
      throw new Error("Cannot read this skill file within its authorized package and size limits.");
    }
  }
}
