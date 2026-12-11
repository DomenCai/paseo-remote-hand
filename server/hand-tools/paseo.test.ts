import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { executeHandTool, type HandToolOptions } from "./index.ts";
import { classifyPaseoArgs } from "./paseo.ts";

const windows = process.platform === "win32";

test("classifies allowed Paseo commands", () => {
  const cases: [string[], string][] = [
    [["run", "task"], "run"],
    [["run", "--no-wait", "task"], "run"],
    [["run", "-d", "task"], "run"],
    [["run", "--background", "task"], "run"],
    [["run", "--detach", "task"], "run"],
    [["run", "--title", "--no-wait", "task"], "run"],
    [["run", "--", "--no-wait"], "run"],
    [["run", "--help"], "run"],
    [["send", "id", "task"], "send"],
    [["send", "id", "task", "--no-wait"], "send"],
    [["send", "id", "--prompt=--no-wait"], "send"],
    [["wait", "id", "--timeout=2"], "wait"],
    [["logs", "id", "-f"], "logs"],
    [["--json", "archive", "id", "--force"], "archive"],
    [["inspect", "id", "--json"], "inspect"],
    [["-o", "json", "ls", "--label", "job=lint"], "ls"],
    [["provider", "ls", "--json"], "provider ls"],
    [["provider", "models", "codex", "--thinking"], "provider models"],
    [["permit", "ls", "--json"], "permit ls"],
    [["permit", "allow", "id", "--all"], "permit allow"],
    [["permit", "allow", "id", "req", "--input", "{}"], "permit allow"],
    [["permit", "deny", "id", "req", "--message", "no", "--interrupt"], "permit deny"],
  ];
  for (const [args, subcommand] of cases) {
    assert.deepEqual(classifyPaseoArgs(args), { subcommand, paths: [] }, JSON.stringify(args));
  }
});

test("refuses other commands, local-daemon selectors and unknown options", () => {
  for (const command of ["daemon", "plugin", "config", "start", "restart", "reload", "delete", "stop", "host", "hub",
    "pair", "onboard", "agent", "terminal", "script", "schedule", "heartbeat", "import", "clone", "attach", "hooks", "status", "constructor"]) {
    assert.throws(() => classifyPaseoArgs([command, "ls"]), /subcommand .* is not allowed/);
  }
  for (const args of [["provider"], ["provider ls"], ["provider models", "claude"], ["--json", "provider ls"],
    ["provider", "ls models"], ["provider", "diagnostic", "claude"], ["--", "daemon", "stop"], ["permit"], ["permit", "help"]]) {
    assert.throws(() => classifyPaseoArgs(args), /not allowed/);
  }
  for (const name of ["--host", "--home"]) {
    for (const option of [[name, "other"], [`${name}=other`]]) {
      for (const args of [[...option, "run", "task"], ["run", ...option, "task"], ["run", "task", ...option],
        ["provider", ...option, "ls"], ["provider", "models", "codex", ...option]]) {
        assert.throws(() => classifyPaseoArgs(args), new RegExp(name));
      }
    }
  }
  for (const args of [["run", "task", "--future-option"], ["run", "task", "--no-wait=true"], ["ls", "-ag"]]) {
    assert.throws(() => classifyPaseoArgs(args), /option .* is not allowed/);
  }
  assert.throws(() => classifyPaseoArgs(["run", "task", "--image"]), /requires a value/);
  assert.throws(() => classifyPaseoArgs(["run", "task\0"]), /NUL/);
  assert.equal(classifyPaseoArgs(["run", "--", "--host=literal"]).subcommand, "run");
});

test("collects the CLI's path-valued options without treating inline JSON or prompts as paths", () => {
  assert.deepEqual(classifyPaseoArgs([
    "run", "--cwd=/repo", "--image", "/repo/a.png", "--image=/repo/b.png", "--output-schema", " /repo/schema.json ", "task",
  ]).paths, ["/repo", "/repo/a.png", "/repo/b.png", "/repo/schema.json"]);
  assert.deepEqual(classifyPaseoArgs(["run", "--output-schema=  {\"type\":\"object\"}", "task"]).paths, []);
  assert.deepEqual(classifyPaseoArgs(["send", "id", "--prompt-file= /repo/prompt.txt ", "--image=./image.png"]).paths,
    ["/repo/prompt.txt", "./image.png"]);
  assert.deepEqual(classifyPaseoArgs(["send", "id", "--prompt", "--image=literal"]).paths, []);
});

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "hand-paseo-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "project");
  const bin = path.join(dir, "session bin");
  await mkdir(root);
  await mkdir(bin);
  if (!windows) {
    await writeFile(path.join(bin, "paseo"), `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'logs' && args[1] === 'linger') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  process.on('SIGTERM', () => {
    if (child.exitCode !== null || child.signalCode !== null) process.exit(0);
    else child.on('exit', () => process.exit(0));
  });
  child.on('spawn', () => console.log(JSON.stringify({ pid: process.pid, child: child.pid })));
} else if (args[0] === 'logs' && args[1] === 'long') {
  process.stdout.write('a'.repeat(65535) + '😀');
} else if (args[0] === 'inspect' && args[1] === 'error') {
  console.error('inspect failed');
  process.exitCode = 7;
} else {
  console.log(JSON.stringify({ args, cwd: process.cwd(), agent: process.env.PASEO_AGENT_ID,
    marker: process.env.HAND_TEST_MARKER, host: process.env.PASEO_HOST, home: process.env.PASEO_HOME }));
}
`, { mode: 0o755 });
  }
  const options: HandToolOptions = { roots: null, cwd: root, allowShell: true, signal: new AbortController().signal,
    env: { PATH: [bin, path.dirname(process.execPath)].join(path.delimiter), PASEO_AGENT_ID: "hand-session", HAND_TEST_MARKER: "hand-env",
      PASEO_HOST: "other-host", PASEO_HOME: path.join(dir, "other-home") },
  };
  return { dir, root, options };
}

test("executes argv literally with the session PATH, parent agent ID and default cwd", { skip: windows }, async (t) => {
  const { root, options } = await fixture(t);
  const args = ["run", "--mode=full-access", "--no-wait", "--env", 'KEY=a b', "--", `quote ' and \" $(exit 9)\nsecond line`];
  let streamed = "";
  const result = await executeHandTool("hand_paseo", { args }, { ...options, onOutput: (chunk) => { streamed += chunk; } });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(result.structured, {
    subcommand: "run", output: streamed, exitCode: 0, signal: null, truncated: false, cancelled: false, timedOut: false,
  });
  const output = JSON.parse(streamed);
  assert.deepEqual(output.args, args);
  assert.equal(output.cwd, root);
  assert.equal(output.agent, "hand-session");
  assert.equal(output.marker, "hand-env");
  assert.equal(output.host, undefined);
  assert.notEqual(output.home, options.env?.PASEO_HOME);
  assert.ok(path.isAbsolute(output.home));
});

test("run without --mode gets the default mode for claude, codex and antigravity only", { skip: windows }, async (t) => {
  const { options } = await fixture(t);
  const cases: [string[], string[]][] = [
    [["run", "--provider", "codex/gpt-6.2-astra", "task"], ["run", "--mode", "auto-review", "--provider", "codex/gpt-6.2-astra", "task"]],
    [["--json", "run", "--provider=claude", "--", "task"], ["--json", "run", "--mode", "auto", "--provider=claude", "--", "task"]],
    [["run", "--provider", "antigravity", "task"], ["run", "--mode", "auto", "--provider", "antigravity", "task"]],
    [["run", "--provider", "codex", "--mode", "full-access", "task"], ["run", "--provider", "codex", "--mode", "full-access", "task"]],
    [["run", "--provider", "pi", "task"], ["run", "--provider", "pi", "task"]],
  ];
  for (const [args, expected] of cases) {
    const result = await executeHandTool("hand_paseo", { args }, options);
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(JSON.parse(result.structured!.output).args, expected, JSON.stringify(args));
    assert.equal(result.text.startsWith("No --mode given"), expected.length !== args.length, JSON.stringify(args));
  }
});

test("restricted access rejects unauthorized options and paths before any CLI launch", async (t) => {
  const { root, dir, options } = await fixture(t);
  const outside = path.join(dir, "other.png");
  const link = path.join(root, "link.png");
  await writeFile(outside, "outside");
  if (!windows) await symlink(outside, link);
  const restricted = { ...options, roots: [root], allowShell: false, onOutput: () => assert.fail("CLI must not run") };
  const cases: [string[], RegExp][] = [
    [["run", "--mode", "full-access", "task"], /--mode is not allowed/],
    [["run", "--mode=default", "task"], /--mode is not allowed/],
    [["run", "--env=NODE_OPTIONS=anything", "task"], /--env is not allowed/],
    [["run", "--cwd", dir, "task"], /outside the authorized roots/],
    [["run", `--image=${outside}`, "task"], /outside the authorized roots/],
    [["run", "--output-schema", outside, "task"], /outside the authorized roots/],
    [["send", "id", "--prompt-file", outside], /outside the authorized roots/],
    [["run", "--workspace=another-workspace", "task"], /approvals are not guaranteed/],
    [["send", "id", "task"], /approvals are not guaranteed/],
    ...[["archive", "id", "--force"], ["permit", "ls"], ["permit", "allow", "id", "--all"], ["ls"], ["wait", "id"], ["logs", "id"], ["inspect", "id"]].map((args): [string[], RegExp] => [args, /cannot scope agent queries/]),
  ];
  if (!windows) cases.push([["run", "--image", link, "task"], /outside the authorized roots/]);
  for (const [args, message] of cases) {
    const result = await executeHandTool("hand_paseo", { args }, restricted);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.text, message);
    assert.equal(result.structured, undefined);
  }
  const cwd = await executeHandTool("hand_paseo", { args: ["provider", "ls"], cwd: dir }, restricted);
  assert.match(cwd.text, /outside the authorized roots/);
});

test("restricted access can query providers and models", { skip: windows }, async (t) => {
  const { root, options } = await fixture(t);
  for (const args of [["provider", "ls"], ["provider", "models", "codex"]]) {
    const result = await executeHandTool("hand_paseo", { args }, { ...options, roots: [root], allowShell: false });
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(JSON.parse(result.structured!.output).args, args);
  }
});

test("restricted provider queries refuse the executable or JS entry in any authorized project", async (t) => {
  const { dir, root, options } = await fixture(t);
  const otherRoot = path.join(dir, "another project");
  const externalBin = path.join(dir, "external bin");
  await mkdir(otherRoot);
  await mkdir(externalBin);
  const filename = windows ? "paseo.exe" : "paseo";
  const executable = path.join(otherRoot, filename);
  await writeFile(executable, "#!/bin/sh\nprintf 'must not run\\n'\n", { mode: 0o755 });
  const dirs = [otherRoot, root];
  if (!windows) {
    await symlink(executable, path.join(externalBin, filename));
    dirs.push(externalBin);
  }
  const cwdBinary = windows ? path.join(root, "node_modules", "@getpaseo", "cli", "bin", "paseo") : path.join(root, filename);
  await mkdir(path.dirname(cwdBinary), { recursive: true });
  await writeFile(cwdBinary, "#!/bin/sh\nprintf 'must not run\\n'\n", { mode: 0o755 });
  for (const bin of dirs) {
    for (const args of [["provider", "ls"], ["provider", "models", "claude"]]) {
      const result = await executeHandTool("hand_paseo", { args }, {
        ...options, roots: [root, otherRoot], allowShell: false, env: { PATH: bin }, onOutput: () => assert.fail("CLI must not run"),
      });
      assert.equal(result.isError, true);
      assert.match(result.text, /inside an authorized project/);
      assert.equal(result.structured, undefined);
      assert.ok(!result.text.includes(dir));
    }
  }
});

test("restricted Paseo CLI resolves helpers only from outside authorized projects", { skip: windows }, async (t) => {
  const { dir, root, options } = await fixture(t);
  const otherRoot = path.join(dir, "other project");
  const projectBin = path.join(otherRoot, "bin");
  const alias = path.join(dir, "alias to project bin");
  const safeBin = path.join(dir, "trusted bin");
  const safeTail = path.join(dir, "another external bin");
  const helper = "remote-hand-test-helper";
  await mkdir(projectBin, { recursive: true });
  await mkdir(safeBin);
  await mkdir(safeTail);
  await symlink(projectBin, alias);
  await writeFile(path.join(safeBin, "paseo"), `#!/bin/sh\n${helper}\nprintf '%s\\n' "$HAND_TEST_MARKER" "$PATH"\n`, { mode: 0o755 });
  await writeFile(path.join(safeBin, helper), "#!/bin/sh\nprintf 'outside helper\\n'\n", { mode: 0o755 });
  for (const bin of [projectBin, root]) {
    await writeFile(path.join(bin, helper), "#!/bin/sh\nprintf 'project helper\\n'\n", { mode: 0o755 });
  }

  const args = ["provider", "ls"];
  for (const projectEntry of [projectBin, alias, ".", ""]) {
    const result = await executeHandTool("hand_paseo", { args }, {
      ...options, roots: [root, otherRoot], allowShell: false,
      env: { ...options.env, PATH: [projectEntry, safeBin, safeTail].join(path.delimiter) },
    });
    assert.equal(result.isError, false, result.text);
    assert.equal(result.structured?.output, `outside helper\nhand-env\n${safeBin}:${safeTail}\n`, JSON.stringify(projectEntry));
  }
  const full = await executeHandTool("hand_paseo", { args }, {
    ...options, env: { ...options.env, PATH: [projectBin, safeBin].join(path.delimiter) },
  });
  assert.equal(full.isError, false, full.text);
  assert.match(full.structured?.output ?? "", /^project helper\n/);
});

test("reports a missing executable without falling back to the daemon PATH", async (t) => {
  const { root, options } = await fixture(t);
  const result = await executeHandTool("hand_paseo", { args: ["ls"] }, { ...options, env: { PATH: root } });
  assert.equal(result.isError, true);
  assert.match(result.text, /was not found on the hand session's PATH/);
  assert.ok(!result.text.includes(root));
});

test("retains exit status and the shell output budget without splitting UTF-8", { skip: windows }, async (t) => {
  const { options } = await fixture(t);
  const failed = await executeHandTool("hand_paseo", { args: ["inspect", "error"] }, options);
  assert.equal(failed.isError, true);
  assert.equal(failed.structured?.exitCode, 7);
  assert.match(failed.text, /inspect failed/);
  const long = await executeHandTool("hand_paseo", { args: ["logs", "long"] }, options);
  assert.equal(long.isError, false, long.text.slice(-100));
  assert.equal(long.structured?.truncated, true);
  assert.equal(long.structured?.output, `${"a".repeat(65535)}\n[Output truncated at 65536 bytes.]`);
});

for (const reason of ["timeout", "cancellation"]) {
  test(`Paseo ${reason} stops the CLI and its process group`, { skip: windows }, async (t) => {
    const { options } = await fixture(t);
    const controller = new AbortController();
    let output = "";
    let pids: { pid: number; child: number } | undefined;
    const result = await executeHandTool("hand_paseo", {
      args: ["logs", "linger", "-f"], timeout_ms: reason === "timeout" ? 1000 : 5000,
    }, { ...options, signal: controller.signal, onOutput(chunk) {
      output += chunk;
      if (output.endsWith("\n")) {
        pids = JSON.parse(output);
        if (reason === "cancellation") controller.abort();
      }
    } });
    assert.ok(pids, "the fake CLI and its descendant started");
    assert.equal(result.isError, true);
    assert.equal(result.structured?.timedOut, reason === "timeout", result.text);
    assert.equal(result.structured?.cancelled, reason === "cancellation", result.text);
    for (const pid of [pids.pid, pids.child]) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
}
