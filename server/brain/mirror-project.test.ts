import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import {
  mirrorProjectName, mirrorWorkspaceId, mirrorWorkspaceKey, mirrorWorkspaceTitle, openMirrorWorkspace, type MirrorProjectClient,
} from "./mirror-project.ts";

const cwd = "/home/u/.paseo/plugin-data/remote-hand/mirrors/MacBook-Pro-670c92dd/paseo-remote-hand/b44f8470";
const root = "/home/u/.paseo/plugin-data/remote-hand/mirrors/MacBook-Pro-670c92dd/paseo-remote-hand";

function fakeProjects(customName: string | null = null, displayName = "paseo-remote-hand", addFails = false) {
  const calls: unknown[][] = [];
  const state = { addFails };
  const client = {
    async addProject(dir: string) {
      calls.push(["add", dir]);
      if (state.addFails) throw new Error("unsupported");
      return {
        requestId: "r", error: null,
        project: {
          projectId: "prj_1", projectDisplayName: customName ?? displayName, projectCustomName: customName,
          projectRootPath: dir, projectKind: "directory" as const,
        },
      };
    },
    async renameProject(projectId: string, name: string | null) {
      calls.push(["rename", projectId, name]);
      return { customName: name };
    },
  } as unknown as MirrorProjectClient;
  return { client, calls, state };
}

function fakeWorkspaces(createFails = false) {
  const calls: unknown[][] = [];
  // pageSize 控制列表分页；failPage 指定第几页（从 0 起）查询失败。
  const state = { createFails, pageSize: 200, failPage: -1 };
  // 宿主里的 workspace：create 用请求的 ID，open 按目录复用、没有时由宿主分配 ID。
  const all: { id: string; workspaceDirectory: string }[] = [];
  const handle = (id: string) => ({
    id,
    get name() { return id; },
    async setTitle(title: string | null) { calls.push(["setTitle", title]); return { title }; },
  }) as unknown as PaseoWorkspaceHandle;
  return {
    calls, state, all,
    workspaces: {
      async open(dir: string) {
        calls.push(["open", dir]);
        let entry = all.find((w) => w.workspaceDirectory === dir);
        if (!entry) all.push(entry = { id: `wks_host${all.length}`, workspaceDirectory: dir });
        return handle(entry.id);
      },
      async create(options: { workspaceId: string; source: { path: string } }) {
        calls.push(["create", options]);
        if (state.createFails) throw new Error("unsupported");
        all.push({ id: options.workspaceId, workspaceDirectory: options.source.path });
        return handle(options.workspaceId);
      },
      async list(options?: { page?: { cursor?: string } }) {
        const index = Number(options?.page?.cursor ?? 0);
        if (index === state.failPage) throw new Error("timeout");
        const start = index * state.pageSize, end = start + state.pageSize;
        const nextCursor = end < all.length ? String(index + 1) : null;
        return { requestId: "r", entries: all.slice(start, end), pageInfo: { hasMore: nextCursor !== null, nextCursor, prevCursor: null } };
      },
      ref(entry: { id: string }) { return handle(entry.id); },
    } as unknown as Parameters<typeof openMirrorWorkspace>[0]["workspaces"],
  };
}

const base = { cwd, project: "paseo-remote-hand", deviceId: "dev-1", deviceName: "MacBook Pro", mirrorId: "m-1" };

test("镜像会话建成后台 workspace（标题 project-<短 ID>），挂到「设备 + 工作树」的共享项目，项目名带设备名", async () => {
  const projects = fakeProjects();
  const ws = fakeWorkspaces();
  await openMirrorWorkspace({ ...base, workspaces: ws.workspaces, projects: async () => projects.client });
  assert.deepEqual(projects.calls, [["add", root], ["rename", "prj_1", "paseo-remote-hand · MacBook Pro"]]);
  assert.deepEqual(ws.calls, [["create", {
    workspaceId: mirrorWorkspaceId("dev-1", "m-1"),
    source: { kind: "directory", path: cwd, projectId: "prj_1" },
    title: "project-b44f8470",
    background: true,
    idempotencyKey: mirrorWorkspaceKey("dev-1", "m-1"),
  }]]);
});

test("项目登记失败时不归组，仍建后台 workspace", async () => {
  const projects = fakeProjects(null, "paseo-remote-hand", true);
  const ws = fakeWorkspaces();
  const warn = console.warn;
  console.warn = () => {};
  try {
    await openMirrorWorkspace({ ...base, workspaces: ws.workspaces, projects: async () => projects.client });
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(ws.calls, [["create", {
    workspaceId: mirrorWorkspaceId("dev-1", "m-1"),
    source: { kind: "directory", path: cwd },
    title: "project-b44f8470",
    background: true,
    idempotencyKey: `${mirrorWorkspaceKey("dev-1", "m-1")}:ungrouped`,
  }]]);
});

test("同一镜像重试时复用已建的 workspace，即使这次项目登记成功、projectId 不同", async () => {
  const projects = fakeProjects(null, "paseo-remote-hand", true);
  const ws = fakeWorkspaces();
  const warn = console.warn;
  console.warn = () => {};
  let first: PaseoWorkspaceHandle, second: PaseoWorkspaceHandle;
  try {
    first = await openMirrorWorkspace({ ...base, workspaces: ws.workspaces, projects: async () => projects.client });
    projects.state.addFails = false;
    second = await openMirrorWorkspace({ ...base, workspaces: ws.workspaces, projects: async () => projects.client });
  } finally {
    console.warn = warn;
  }
  assert.equal(second.id, first.id);
  assert.equal(ws.calls.filter(([op]) => op === "create").length, 1);
});

test("首次 create 失败走了 open 兜底、之后建 agent 失败，重试时找回同一个 workspace，不再新建", async () => {
  const projects = fakeProjects();
  const ws = fakeWorkspaces(true);
  const warn = console.warn;
  console.warn = () => {};
  let first: PaseoWorkspaceHandle, second: PaseoWorkspaceHandle;
  try {
    first = await openMirrorWorkspace({ ...base, workspaces: ws.workspaces, projects: async () => projects.client });
    ws.state.createFails = false;
    second = await openMirrorWorkspace({ ...base, workspaces: ws.workspaces, projects: async () => projects.client });
  } finally {
    console.warn = warn;
  }
  assert.equal(second.id, first.id);
  assert.equal(ws.all.length, 1);
  assert.equal(ws.calls.filter(([op]) => op === "create").length, 1);
});

test("分页查询中途失败：已按目录找到的直接复用；还没找到就报错，不创建", async () => {
  const projects = fakeProjects();
  const found = fakeWorkspaces();
  found.all.push({ id: "wks_host0", workspaceDirectory: cwd }, { id: "wks_other", workspaceDirectory: "/elsewhere/x" });
  Object.assign(found.state, { pageSize: 1, failPage: 1 });
  const reused = await openMirrorWorkspace({ ...base, workspaces: found.workspaces, projects: async () => projects.client });
  assert.equal(reused.id, "wks_host0");
  assert.equal(found.calls.filter(([op]) => op === "create").length, 0);

  const missing = fakeWorkspaces();
  missing.all.push({ id: "wks_other", workspaceDirectory: "/elsewhere/x" }, { id: "wks_host1", workspaceDirectory: cwd });
  Object.assign(missing.state, { pageSize: 1, failPage: 1 });
  await assert.rejects(openMirrorWorkspace({ ...base, workspaces: missing.workspaces, projects: async () => projects.client }), /timeout/);
  assert.equal(missing.calls.filter(([op]) => op === "create" || op === "open").length, 0);
});

test("用户已改过项目名时不覆盖", async () => {
  const projects = fakeProjects("我的项目");
  const ws = fakeWorkspaces();
  await openMirrorWorkspace({ ...base, workspaces: ws.workspaces, projects: async () => projects.client });
  assert.deepEqual(projects.calls, [["add", root]]);
});

test("创建后台 workspace 失败时退回 open(cwd)，并设置标题", async () => {
  const projects = fakeProjects();
  const failing = fakeWorkspaces(true);
  const warn = console.warn;
  console.warn = () => {};
  try {
    await openMirrorWorkspace({ ...base, workspaces: failing.workspaces, projects: async () => projects.client });
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(failing.calls.slice(1), [["open", cwd], ["setTitle", "project-b44f8470"]]);

  const plain = fakeWorkspaces();
  await openMirrorWorkspace({ ...base, workspaces: plain.workspaces });
  assert.equal((plain.calls[0]?.[1] as { background?: boolean }).background, true);
});

test("幂等键只取决于设备和镜像，项目名缺设备名时只用项目名", () => {
  assert.equal(mirrorWorkspaceKey("dev-1", "m-1"), mirrorWorkspaceKey("dev-1", "m-1"));
  assert.notEqual(mirrorWorkspaceKey("dev-1", "m-1"), mirrorWorkspaceKey("dev-2", "m-1"));
  assert.equal(mirrorProjectName("app", "  "), "app");
  assert.equal(mirrorProjectName("app", "Mac"), "app · Mac");
  assert.equal(mirrorWorkspaceTitle(cwd), "project-b44f8470");
  assert.match(mirrorWorkspaceId("dev-1", "m-1"), /^wks_[a-f0-9]{16}$/);
});
