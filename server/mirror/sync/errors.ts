import { formatMirrorError, MIRROR_LIMITS, mirrorJsonBytes, parseMirrorError, SyncReportSchema, type MirrorErrorCode, type SyncReport } from "../../../shared/mirror.ts";
import { ProtocolError } from "../../frames.ts";

/**
 * 发给对端的镜像错误。ProtocolError 的说明会原样传给对端（见 protocol.ts 的 #respond），
 * 普通 Error 只会变成没有说明的 failure，所以 brain 端的 mirror.* handler 一律抛这个。
 */
export function mirrorError(code: MirrorErrorCode, detail: string): ProtocolError {
  return new ProtocolError("failure", formatMirrorError(code, detail));
}

/** 流 reset 只传协议错误码。业务失败放进 result，明细按实际 JSON 字节截断，保留总数。 */
export function boundedSyncReport(report: SyncReport): SyncReport {
  if (SyncReportSchema.safeParse(report).success) return report;
  const conflicts: SyncReport["conflicts"] = [];
  const notWrittenBack: SyncReport["notWrittenBack"] = [];
  const output = {
    ...report, conflicts, notWrittenBack,
    conflictCount: report.conflictCount ?? report.conflicts.length,
    notWrittenBackCount: report.notWrittenBackCount ?? report.notWrittenBack.length,
  };
  let bytes = mirrorJsonBytes(output);
  let keepConflicts = true, keepSkipped = true;
  function append<T extends string | SyncReport["notWrittenBack"][number]>(list: T[], item: T) {
    // 计入实际的 JSON 转义及分隔逗号。
    const added = Buffer.byteLength(JSON.stringify(item)) + (list.length ? 1 : 0);
    if (bytes + added > MIRROR_LIMITS.syncReportBytes) return false;
    bytes += added;
    list.push(item);
    return true;
  }
  for (let i = 0; i < MIRROR_LIMITS.reportPaths && (keepConflicts || keepSkipped); i++) {
    if (keepConflicts) keepConflicts = i < report.conflicts.length && append(conflicts, report.conflicts[i]);
    if (keepSkipped) keepSkipped = i < report.notWrittenBack.length && append(notWrittenBack, report.notWrittenBack[i]);
  }
  return SyncReportSchema.parse(output);
}

/** 从本机或对端的错误里取出镜像错误码；不是镜像错误时返回 undefined。 */
export function mirrorErrorOf(error: unknown): { code: MirrorErrorCode; detail: string } | undefined {
  return error instanceof Error ? parseMirrorError(error.message) : undefined;
}
