import { createServer } from "node:http";
import type { Socket } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { Target } from "./identity.ts";
import type { Peer } from "./protocol.ts";
import { MAX_WIRE_BYTES, protectedPeer, reconnectDelay } from "./relay.ts";

const LOOPBACK = "127.0.0.1";
export const TUNNEL_PATH = "/remote-hand/tunnel";
const WS_OPTIONS = { maxPayload: MAX_WIRE_BYTES, perMessageDeflate: false } as const;
type DaemonKey = Extract<Parameters<typeof protectedPeer>[1], { daemonKeyPair: unknown }>["daemonKeyPair"];

export interface TunnelTarget {
  readonly serverId: string;
  readonly publicKeyB64: string;
}

/**
 * 在 brain 本机 127.0.0.1 上额外开启一个本地回环 WebSocket 入口，供用户通过 SSH 反向隧道
 * （`ssh -N -R 127.0.0.1:<port>:127.0.0.1:<port> <hand>`）把 hand 流量送回 brain。
 *
 * 与 relay 通道完全独立、可并行运行；所有入站连接照常经 `protectedPeer` 完成 Noise 端到端加密
 * 并交给 `BrainService.accept` 做设备认证与撤销校验。
 */
export function startTunnelServer(
  target: Pick<Target, "serverId">,
  port: number,
  daemonKeyPair: DaemonKey,
  accept: (peer: Peer) => void,
  onStatus?: (error?: string) => void,
): () => void {
  const sockets = new Set<Socket>();
  const peers = new Set<Peer>();
  let http: ReturnType<typeof createServer> | undefined;
  let wss: WebSocketServer | undefined;
  let retry: NodeJS.Timeout | undefined;
  let attempt = 0;
  let stopped = false;

  function teardown() {
    wss?.close();
    wss = undefined;
    for (const peer of peers) peer.close();
    peers.clear();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    http?.close();
    http = undefined;
  }

  function listen() {
    if (stopped) return;
    const server = http = createServer((_req, res) => { res.writeHead(404).end(); });
    server.maxConnections = 32;
    server.setTimeout(10_000);
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    const ws = wss = new WebSocketServer({ ...WS_OPTIONS, server, path: TUNNEL_PATH });
    ws.on("connection", (socket, req) => {
      if (stopped) {
        socket.terminate();
        return;
      }
      try {
        const parsed = new URL(req.url ?? "/", `ws://${LOOPBACK}`);
        const requestedServerId = parsed.searchParams.get("serverId");
        if (requestedServerId !== target.serverId) {
          socket.close(1008, "serverId mismatch");
          return;
        }
      } catch {
        socket.close(1008, "invalid request url");
        return;
      }
      const peer = protectedPeer(socket, { daemonKeyPair });
      peers.add(peer);
      void peer.closed.then(() => peers.delete(peer));
      try { accept(peer); } catch { peer.close(); }
    });
    ws.once("error", (error) => {
      if (stopped) return;
      const code = (error as NodeJS.ErrnoException).code;
      onStatus?.(code ? `SSH tunnel listener failed (${code}).` : "SSH tunnel listener failed.");
      teardown();
      retry = setTimeout(listen, reconnectDelay(attempt++));
    });
    server.listen(port, LOOPBACK, () => {
      if (stopped) {
        teardown();
        return;
      }
      attempt = 0;
      onStatus?.(undefined);
    });
  }

  listen();
  return () => {
    stopped = true;
    clearTimeout(retry);
    teardown();
  };
}

/** hand 通过本机回环隧道端口直连 brain，照常走 Noise 端到端加密与设备认证。 */
export function connectTunnel(port: number, target: TunnelTarget, signal: AbortSignal): Peer {
  signal.throwIfAborted();
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid tunnel port.");
  const url = `ws://${LOOPBACK}:${port}${TUNNEL_PATH}?serverId=${encodeURIComponent(target.serverId)}`;
  const socket = new WebSocket(url, { ...WS_OPTIONS, handshakeTimeout: 8_000 });
  const peer = protectedPeer(socket, { daemonPublicKeyB64: target.publicKeyB64 });
  const abort = () => peer.close();
  signal.addEventListener("abort", abort, { once: true });
  void peer.closed.then(() => signal.removeEventListener("abort", abort));
  return peer;
}
