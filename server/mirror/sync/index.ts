// 入口按角色划分：hand 运行同步；brain 提供镜像文件的传输与存储。
export { createMirrorSync, mirrorSyncStateSchema } from "./engine.ts";
export { createMirrorRequestHandlers, readMirrorInfo } from "./brain-service.ts";
export { isGitWorktree } from "./source.ts";
export { createLocalMirrorRegistry } from "./local-mirrors.ts";
