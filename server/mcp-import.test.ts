import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createCapabilities, blockedEndpoint } from "./hand-capabilities.ts";
import { StateStore } from "./state.ts";

test("四个来源导入、间接凭据、白名单、重复处理和快照脱敏", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "hand-import-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = new StateStore(join(home, "state")),
    codex = join(home, "codex-home");
  const c = createCapabilities(
    state,
    blockedEndpoint(home, () => 23567),
    home,
    codex,
  );
  t.after(c.close);
  const file = async (p: string, s: string) => {
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, s);
  };
  const url = "https://tools.invalid/mcp?key=fixture-secret";
  await file(
    join(codex, "config.toml"),
    `[mcp_servers."same"]
url = "${url}"
enabled_tools = ["query"]
env_http_headers = { X = "FIXTURE_VAR" }
http_headers = { Y = "fixture-secret" }
bearer_token_env_var = "TOKEN_NAME"
[mcp_servers.same.http_headers_helper]
command = "fixture-helper"
args = ["--json"]
`,
  );
  const writeJson = (p: string, s: object) =>
    file(join(home, p), JSON.stringify({ mcpServers: s, projects: { fake: { mcpServers: { hidden: { url } } } } }));
  await writeJson(".claude.json", {
    same: { type: "http", url, headersHelper: "fixture-helper" },
    process: { command: "dummy" },
    old: { type: "sse", url },
    auth: { url, oauth: {} },
    paseo: { url },
    loop: { url: "http://localhost:23567/mcp" },
  });
  await writeJson(".pi/agent/mcp.json", {
    pi: {
      url,
      headers: { Authorization: "Bearer $FIXTURE_PI_TOKEN" },
      exposure: "hidden",
      toolExposure: { "read_*": "direct", query: "direct", read_private: "hidden" },
    },
  });
  await writeJson(".gemini/antigravity/mcp_config.json", { ag: { serverUrl: url, tools: ["query"] } });
  const op = c.operations,
    preview = await op.importPreview("codex");
  assert.deepEqual(preview.candidates[0].copiedSecretHeaders, ["Y"]);
  assert.ok(!JSON.stringify(preview).includes("fixture-secret"));
  await op.importApply("codex", [{ key: "same", onDuplicate: "add" }]);
  let s = state.current.capabilities.servers[0];
  assert.deepEqual(s.allow, ["query"]);
  assert.equal(s.enabled, false);
  assert.equal(s.bearer, "TOKEN_NAME");
  assert.equal(s.envHeaders.X, "FIXTURE_VAR");
  const original = s.id;
  let p = await op.importPreview("claude");
  assert.deepEqual(
    p.candidates.map((r) => r.reason),
    [undefined, "stdio", "sse", "oauth", "paseo", "remote-hand"],
  );
  assert.equal(p.candidates[0].duplicateOf, original);
  assert.ok(p.candidates[0].changedFields?.includes("helper"));
  assert.deepEqual(await op.importApply("claude", [{ key: "same", onDuplicate: "skip" }]), { added: 0, replaced: 0, skipped: 1 });
  await op.importPreview("claude");
  await op.importApply("claude", [{ key: "same", onDuplicate: "replace" }]);
  s = state.current.capabilities.servers[0];
  assert.equal(s.id, original);
  assert.equal(s.helper, "fixture-helper");
  assert.equal(s.headers.Y, undefined);
  for (const [source, key] of [
    ["pi", "pi"],
    ["antigravity", "ag"],
  ] as const) {
    p = await op.importPreview(source);
    assert.equal(p.candidates[0].duplicateOf, original);
    await op.importApply(source, [{ key, onDuplicate: "add" }]);
  }
  assert.deepEqual(
    state.current.capabilities.servers.slice(1).map((s) => s.allow),
    [null, ["query"]],
  );
  assert.equal(state.current.capabilities.servers[1].bearer, "FIXTURE_PI_TOKEN");
  const piId = state.current.capabilities.servers[1].id;
  state.update((s) => {
    const pi = s.capabilities.servers[1];
    pi.enabled = true;
    pi.tools = ["query", "read_one", "read_private", "other"].map((name) => ({ name, inputSchema: { type: "object" as const } }));
  });
  assert.deepEqual(
    (await c.capture(true)).routes.map((r) => r.upstream),
    ["query", "read_one"],
  );
  op.setToolEnabled(piId, "other", true);
  assert.deepEqual(
    (await c.capture(true)).routes.map((r) => r.upstream),
    ["query", "read_one", "other"],
  );
  assert.equal((await op.importPreview("pi")).candidates[0].duplicateOf, piId);
  await writeJson(".pi/agent/mcp.json", { pi: { url, headers: { X: "changed-after-preview" } } });
  await assert.rejects(op.importApply("pi", [{ key: "pi", onDuplicate: "replace" }]), /preview/i);
  const views: unknown[] = [];
  const ctl = new AbortController();
  c.snapshots.watch({
    signal: ctl.signal,
    push: async (s) => {
      views.push(s);
    },
  } as Parameters<typeof c.snapshots.watch>[0]);
  ctl.abort();
  assert.doesNotMatch(JSON.stringify(views), /fixture-secret|fixture-helper/);
  await file(join(home, "paseo.pid"), JSON.stringify({ listen: "0.0.0.0:12345" }));
  for (const url of ["http://127.0.0.1:12345/mcp", "http://127.0.0.1:23567/test"])
    await assert.rejects(() => op.add({ name: "alias", url, headers: {} }));
});

test("保存没有实际变化的配置保留已启用服务、工具快照与配置版本", async t => {
  const home = await mkdtemp(join(tmpdir(), "hand-unchanged-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new StateStore(join(home, "state"));
  const c = createCapabilities(store, () => undefined, home, join(home, "codex"));
  t.after(c.close);
  const { id } = await c.operations.add({ name: "example", url: "https://fixture.invalid/mcp", headers: { X: "a", Y: "b" } });
  store.update(s => {
    const server = s.capabilities.servers[0];
    server.enabled = true; server.tools = [{ name: "query", inputSchema: { type: "object" } }];
    server.lastTest = { at: new Date().toISOString(), ok: true };
  });
  const before = store.current;
  await c.operations.update({ id });
  await c.operations.update({ id, name: "example", url: "https://fixture.invalid:443/mcp", headers: { Y: "b", X: "a" }, headersHelper: null });
  assert.equal(store.current, before); // 没有调用 StateStore.update，也不会发布新快照。
  await c.operations.update({ id, headers: { X: "changed", Y: "b" } });
  const after = store.current.capabilities.servers[0];
  assert.equal(after.enabled, false); assert.notEqual(after.revision, before.capabilities.servers[0].revision);
});

test("同批导入同 URL 的两个账号时只与批次开始前的服务去重", async t => {
  const home = await mkdtemp(join(tmpdir(), "hand-batch-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new StateStore(join(home, "state"));
  const c = createCapabilities(store, () => undefined, home, join(home, "codex"));
  t.after(c.close);
  const url = "https://fixture.invalid/mcp";
  await writeFile(join(home, ".claude.json"), JSON.stringify({mcpServers:{
    first:{url,headers:{Account:"one"}}, second:{url,headers:{Account:"two"}},
  }}));
  const preview = await c.operations.importPreview("claude");
  assert.ok(preview.candidates.every(r => !r.duplicateOf));
  const items = preview.candidates.map(r => ({key:r.key,onDuplicate:"skip" as const}));
  assert.deepEqual(await c.operations.importApply("claude",items), {added:2,replaced:0,skipped:0});
  assert.deepEqual(store.current.capabilities.servers.map(s => [s.name,s.headers.Account]), [["first","one"],["second","two"]]);
  await c.operations.importPreview("claude");
  assert.deepEqual(await c.operations.importApply("claude",items), {added:0,replaced:0,skipped:2});
});

test("同批两项替换同一个已有服务时整批拒绝，不做部分写入", async t => {
  const home = await mkdtemp(join(tmpdir(), "hand-batch-replace-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new StateStore(join(home, "state"));
  const c = createCapabilities(store, () => undefined, home, join(home, "codex"));
  t.after(c.close);
  const url = "https://fixture.invalid/mcp";
  await c.operations.add({ name: "existing", url, headers: { Account: "old" } });
  await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: {
    work: { url, headers: { Account: "work" } }, personal: { url, headers: { Account: "personal" } },
  } }));
  const preview = await c.operations.importPreview("claude");
  assert.ok(preview.candidates.every(r => r.duplicateOf));
  const before = JSON.stringify(store.current.capabilities.servers);
  await assert.rejects(c.operations.importApply("claude", [
    { key: "work", onDuplicate: "replace" }, { key: "personal", onDuplicate: "replace" },
  ]), /would both replace/);
  assert.equal(JSON.stringify(store.current.capabilities.servers), before);
  assert.deepEqual(await c.operations.importApply("claude", [
    { key: "work", onDuplicate: "replace" }, { key: "personal", onDuplicate: "add" },
  ]), { added: 1, replaced: 1, skipped: 0 });
  assert.deepEqual(store.current.capabilities.servers.map(s => s.headers.Account).sort(), ["personal", "work"]);
});

test("导入按声明识别 HTTP 和旧 SSE，不从 /sse 路径推断传输类型", async t => {
  const home = await mkdtemp(join(tmpdir(), "hand-import-transport-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const caps = createCapabilities(new StateStore(join(home, "state")), () => undefined, home, join(home, "codex"));
  t.after(caps.close);
  const url = "https://fixture.invalid/sse";
  await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: {
    explicit: { type: "http", url }, streamable: { transport: "streamable-http", url },
    implicit: { url }, legacy: { type: "sse", url: "https://fixture.invalid/mcp" },
  } }));
  const { candidates } = await caps.operations.importPreview("claude");
  assert.deepEqual(candidates.map(c => [c.key, c.transport, c.importable, c.reason]), [
    ["explicit", "http", true, undefined], ["streamable", "http", true, undefined],
    ["implicit", "http", true, undefined], ["legacy", "sse", false, "sse"],
  ]);
  const items = candidates.filter(c => c.importable).map(c => ({ key: c.key, onDuplicate: "add" as const }));
  assert.deepEqual(await caps.operations.importApply("claude", items), { added: 3, replaced: 0, skipped: 0 });
});
