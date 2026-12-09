// 公共框架里尚未实现的桩统一抛这个错误。实现任务完成后，对应的桩里不应再出现它。
export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`Not implemented yet: ${what}`);
    this.name = "NotImplementedError";
  }
}
