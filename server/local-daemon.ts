import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { localDaemonAddress } from "./daemon-location.mjs";
import { ProtocolError } from "./frames.ts";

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
    async cancelAgent(agentId: string) { await (await get()).client.cancelAgent(agentId); },
    async configureAgent(agentId: string, changes: { model?: string; modeId?: string; thinkingOptionId?: string | null }) {
      let client: ReturnType<typeof createHostClient>;
      try {
        ({ client } = await get());
      } catch {
        throw new ProtocolError("failure", "Brain could not reach its local Paseo daemon.");
      }
      if (changes.model !== undefined) await client.setAgentModel(agentId, changes.model);
      if (changes.modeId !== undefined) await client.setAgentMode(agentId, changes.modeId);
      if (changes.thinkingOptionId !== undefined) await client.setAgentThinkingOption(agentId, changes.thinkingOptionId);
    },
    async reloadSelf() { await (await get()).client.reloadPlugin("remote-hand"); },
    async close() {
      stopped = true;
      await client?.close();
    },
  };
}
