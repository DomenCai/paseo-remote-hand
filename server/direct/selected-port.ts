import type { ConnectionPort } from "../protocol.ts";
import { ProtocolError, RequestNotSent, type Json } from "../frames.ts";

type Handler = Parameters<ConnectionPort["handle"]>[1];

export class DirectLinkLost extends ProtocolError {
  constructor() { super("disconnected", "EasyTier disconnected; new operations use relay."); }
}

/** 生命周期受认证 relay 控制；每项操作创建时绑定一条物理链路。 */
export class SelectedPort implements ConnectionPort {
  #direct?: ConnectionPort;
  #handlers = new Map<string, { handler: Handler; relay: () => void; direct?: () => void }>();
  readonly signal: AbortSignal;
  // 直连与 relay 连着同一个对端插件，能力以认证过的 relay 连接为准。
  readonly #relay: ConnectionPort;

  constructor(relay: ConnectionPort) {
    this.#relay = relay;
    this.signal = relay.signal;
  }

  setDirect(port: ConnectionPort) {
    this.signal.throwIfAborted();
    port.signal.throwIfAborted();
    if (this.#direct) throw new Error("A direct port is already installed.");
    this.#direct = port;
    const unbind = () => {
      if (this.#direct !== port) return;
      this.#direct = undefined;
      this.#preferred = undefined;
      for (const binding of this.#handlers.values()) {
        binding.direct?.();
        binding.direct = undefined;
      }
    };
    port.signal.addEventListener("abort", unbind, { once: true });
    for (const [method, binding] of this.#handlers) binding.direct = port.handle(method, binding.handler);
  }

  // 安装 handler 和启用出站分开。等对端确认 handler 已安装，再向直连发起新操作。
  #preferred?: ConnectionPort;
  preferDirect(port: ConnectionPort) {
    if (this.#direct !== port || port.signal.aborted) return;
    this.#preferred = port;
  }

  #select() {
    this.signal.throwIfAborted();
    return this.#preferred && !this.#preferred.signal.aborted ? this.#preferred : this.#relay;
  }

  async request(...args: Parameters<ConnectionPort["request"]>) {
    let port: ConnectionPort;
    try { port = this.#select(); } catch (error) {
      throw error instanceof ProtocolError ? new RequestNotSent(error) : error;
    }
    try {
      return await port.request(...args);
    } catch (error) {
      // 清单页只读，已断开的直连无法取回响应；用原游标向同一对端补读一次。
      if (args[0] !== "mirror.manifest" || port === this.#relay || !port.signal.aborted ||
          this.signal.aborted || args[2]?.aborted || !(error instanceof ProtocolError) || error.code !== "disconnected") throw error;
      return this.#relay.request(...args);
    }
  }

  open(...args: Parameters<ConnectionPort["open"]>) {
    const port = this.#select();
    const source = port.open(...args);
    if (args[0] === "tool.call") console.info(`Remote hand tool.call transport=${port === this.#relay ? "relay" : "direct"}`);
    if (port === this.#relay) return source;
    return {
      [Symbol.asyncIterator](): AsyncIterator<Json> {
        const reader = source[Symbol.asyncIterator]();
        return {
          async next() {
            try { return await reader.next(); } catch (error) {
              if (port.signal.aborted && !args[2]?.aborted) throw new DirectLinkLost();
              throw error;
            }
          },
          return: (value) => reader.return?.(value) ?? Promise.resolve({ value, done: true }),
        };
      },
    };
  }

  handle(method: string, handler: Handler) {
    const binding = {
      handler, relay: this.#relay.handle(method, handler),
      direct: this.#direct?.handle(method, handler),
    };
    this.#handlers.set(method, binding);
    return () => {
      binding.relay();
      binding.direct?.();
      if (this.#handlers.get(method) === binding) this.#handlers.delete(method);
    };
  }
}
