import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { localDaemonAddress } from "./daemon-location.mjs";

export async function openLocalFolder(folder: string): Promise<void> {
  const opener = process.platform === "darwin" ? "/usr/bin/open"
    : process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe")
    : process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? "/usr/bin/xdg-open" : undefined;
  if (!opener) throw new Error("No desktop file manager is available on this brain. Use the path shown in settings.");
  try {
    if (process.platform === "win32") {
      // Explorer 会把请求交给现有窗口，退出码和进程寿命不表示打开结果。
      await new Promise<void>((resolve, reject) => {
        const child = spawn(opener, [folder], { detached: true, stdio: "ignore", windowsHide: false });
        child.once("error", reject);
        child.once("spawn", () => { child.unref(); resolve(); });
      });
    } else await promisify(execFile)(opener, [folder], { timeout: 10_000, windowsHide: true });
  } catch { throw new Error("The brain could not open its file manager. Use the path shown in settings."); }
}

export function createLocalDaemon(home: string) {
  let client: ReturnType<typeof createHostClient> | undefined;
  let pending: Promise<{ client: ReturnType<typeof createHostClient>; paseo: ReturnType<typeof createPaseoApi> }> | undefined;
  let stopped = false;

  async function connect() {
    if (stopped) throw new Error("Remote hand plugin has stopped.");
    const read = (name: string) => readFileSync(join(home, name), "utf8").trim();
    const address = localDaemonAddress(JSON.parse(read("paseo.pid")).listen);
    const serverId = read("server-id");
    const connection = client = createHostClient(address, {
      clientId: `remote-hand-brain-${randomUUID()}`, clientType: "cli",
      localCredential: () => read("local-credential"),
      connectTimeoutMs: 5_000, reconnect: { enabled: false },
    });
    try {
      await connection.connect();
      if (connection.getLastServerInfoMessage()?.serverId !== serverId)
        throw new Error("Unexpected local Paseo daemon.");
      if (stopped) throw new Error("Remote hand plugin has stopped.");
      return { client: connection, paseo: createPaseoApi(connection) };
    } catch (error) {
      await connection.close();
      if (client === connection) client = undefined;
      throw error;
    }
  }

  function get() {
    if (client?.getConnectionState().status === "disconnected") {
      void client.close();
      client = undefined;
      pending = undefined;
    }
    if (!pending) {
      const attempt = connect();
      pending = attempt;
      void attempt.catch(() => {
        if (pending === attempt) pending = undefined;
        if (!stopped) console.error("Remote hand could not open its local daemon connection.");
      });
    }
    return pending;
  }

  return {
    async api() { return (await get()).paseo; },
    async subagents() { return (await get()).client; },
    async projects() { return (await get()).client; },
    async cancelAgent(agentId: string) { await (await get()).client.cancelAgent(agentId); },
    async reloadSelf() { await (await get()).client.reloadPlugin("remote-hand"); },
    async close() {
      stopped = true;
      await client?.close();
    },
  };
}
