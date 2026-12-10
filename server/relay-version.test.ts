import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { exportPublicKey, generateKeyPair } from "@getpaseo/relay/e2ee";
import { WebSocket, WebSocketServer } from "ws";
import { PROTOCOL_VERSION } from "./protocol.ts";
import { protectedPeer } from "./relay.ts";

for (const first of ["hand", "brain"] as const) {
  test(`先升级 ${first}：加密 WebSocket 两端均在认证前拒绝，要求升级另一侧`, { timeout: 5000 }, async (t) => {
    const daemonKeyPair = generateKeyPair();
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => {
      for (const socket of server.clients) socket.terminate();
      server.close();
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const handVersion = first === "hand" ? PROTOCOL_VERSION : PROTOCOL_VERSION - 1;
    const brainVersion = first === "brain" ? PROTOCOL_VERSION : PROTOCOL_VERSION - 1;
    const handPlugin = first === "hand" ? "2.0.0" : "1.0.0";
    const brainPlugin = first === "brain" ? "2.0.0" : "1.0.0";
    const accepted = once(server, "connection");
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
    t.after(() => socket.terminate());
    const hand = protectedPeer(socket, { daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey) },
      { version: handVersion, pluginVersion: handPlugin });
    const [serverSocket] = await accepted;
    const brain = protectedPeer(serverSocket, { daemonKeyPair }, { version: brainVersion, pluginVersion: brainPlugin });
    let admitted = false;
    brain.serve(() => { admitted = true; return null; });
    const update = first === "hand" ? "brain" : "hand";
    await assert.rejects(hand.request("auth.resume"), { code: "version",
      message: `Incompatible Remote Hand protocol: local hand plugin ${handPlugin} (protocol v${handVersion}), brain plugin ${brainPlugin} (protocol v${brainVersion}). Update Remote Hand on the ${update}.` });
    await assert.rejects(brain.ready, { code: "version",
      message: `Incompatible Remote Hand protocol: local brain plugin ${brainPlugin} (protocol v${brainVersion}), hand plugin ${handPlugin} (protocol v${handVersion}). Update Remote Hand on the ${update}.` });
    assert.equal(admitted, false);
    assert.equal(hand.port, undefined);
    assert.equal(brain.port, undefined);
  });
}
