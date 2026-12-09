import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { exportPublicKey, generateKeyPair } from "@getpaseo/relay/e2ee";
import { BrainService } from "./brain.ts";
import { HandService } from "./hand.ts";
import { StateStore } from "./state.ts";
import { connectTunnel, startTunnelServer } from "./tunnel.ts";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("No port"));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function eventually(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("Timed out waiting for condition");
}

test("startTunnelServer 与 connectTunnel 完成 Noise 握手，并拒绝不匹配的 serverId", async () => {
  const port = await freePort();
  const keyPair = generateKeyPair();
  const target = {
    serverId: "brain-tunnel-server-id",
    publicKeyB64: exportPublicKey(keyPair.publicKey),
  };

  let ready!: () => void;
  const listening = new Promise<void>((resolve) => { ready = resolve; });
  const stop = startTunnelServer(
    target,
    port,
    keyPair,
    (peer) => {
      peer.serve((method) => {
        if (method === "describe") return { ok: true };
        throw new Error(`Unexpected method: ${method}`);
      });
    },
    (error) => { if (!error) ready(); },
  );

  const ac = new AbortController();
  try {
    await listening;
    const good = connectTunnel(port, target, ac.signal);
    try {
      assert.deepEqual(await good.request("describe"), { ok: true });
    } finally {
      good.close();
    }

    const wrong = connectTunnel(port, { ...target, serverId: "wrong-server-id" }, ac.signal);
    try {
      await assert.rejects(wrong.request("describe"));
    } finally {
      wrong.close();
    }
  } finally {
    ac.abort();
    stop();
  }
});

test("Brain 与 Hand 通过可选 SSH 回环隧道配对、通信与撤销，且不覆盖原有 relay 配置", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "remote-hand-tunnel-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();

  const brainStore = new StateStore(path.join(dir, "brain"));
  const originalRelay = brainStore.current.endpoint.relay;
  const brain = new BrainService(brainStore);
  // 只开启可选的回环隧道入口，不调用 brain.start() 连外部 relay，验证纯隧道也能完成全生命周期。
  brain.setTunnel({ enabled: true, port });
  t.after(() => brain.stop());
  assert.equal(brainStore.current.endpoint.relay, originalRelay);
  assert.deepEqual(brain.tunnel(), { enabled: true, port });

  const handStore = new StateStore(path.join(dir, "hand"));
  const hand = new HandService(handStore);
  t.after(() => hand.stop());

  const { pairingCode } = brain.invite("devbox");
  const preview = await hand.preview(pairingCode, port);
  assert.equal(preview.relay, originalRelay);

  const { brainId } = await hand.add(
    pairingCode,
    "My Brain",
    preview.risks.map(({ code }) => code),
    port,
  );

  await eventually(() => hand.brains().some((b) => b.brainId === brainId && b.status === "connected" && b.transport === "tunnel"));
  const listed = hand.brains().find((b) => b.brainId === brainId)!;
  assert.equal(listed.relay, originalRelay);
  assert.equal(listed.tunnelPort, port);
  assert.equal(brain.devices().some((d) => d.online), true);

  // 清除 tunnelPort 后保留原 relay 配置，可随时切回 relay
  hand.setTunnel(brainId, null);
  assert.equal(hand.brains().find((b) => b.brainId === brainId)?.tunnelPort, null);
  assert.equal(hand.brains().find((b) => b.brainId === brainId)?.relay, originalRelay);

  // 重新指定 tunnelPort 恢复隧道并验证远程撤销
  hand.setTunnel(brainId, port);
  await eventually(() => hand.brains().some((b) => b.brainId === brainId && b.status === "connected" && b.transport === "tunnel"));
  const removed = await hand.remove(brainId);
  assert.equal(removed.remoteRevoked, true);
  assert.equal(brain.devices().length, 0);
});
