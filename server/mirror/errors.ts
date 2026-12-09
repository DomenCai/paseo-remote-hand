import { formatMirrorError, parseMirrorError, type MirrorErrorCode } from "../../shared/mirror.ts";
import { ProtocolError } from "../frames.ts";

/**
 * 发给对端的镜像错误。ProtocolError 的说明会原样传给对端（见 protocol.ts 的 #respond），
 * 普通 Error 只会变成没有说明的 failure，所以 brain 端的 mirror.* handler 一律抛这个。
 */
export function mirrorError(code: MirrorErrorCode, detail: string): ProtocolError {
  return new ProtocolError("failure", formatMirrorError(code, detail));
}

/** 从本机或对端的错误里取出镜像错误码；不是镜像错误时返回 undefined。 */
export function mirrorErrorOf(error: unknown): { code: MirrorErrorCode; detail: string } | undefined {
  return error instanceof Error ? parseMirrorError(error.message) : undefined;
}
