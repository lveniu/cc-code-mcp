import { BusinessError } from "./errors.js";

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal: AbortSignal;
  onAbort: () => void;
}

export class ConcurrencyLimiter {
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Concurrency limit must be a positive integer");
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw this.cancelledError(signal);
    if (this.active < this.limit) {
      this.active += 1;
      return this.createRelease();
    }

    return await new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(this.cancelledError(signal));
        },
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.dispatch();
    };
  }

  private dispatch(): void {
    while (this.active < this.limit && this.queue.length > 0) {
      const waiter = this.queue.shift();
      if (!waiter) return;
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal.aborted) {
        waiter.reject(this.cancelledError(waiter.signal));
        continue;
      }
      this.active += 1;
      waiter.resolve(this.createRelease());
    }
  }

  private cancelledError(signal: AbortSignal): BusinessError {
    const timedOut = signal.reason instanceof Error && signal.reason.name === "TimeoutError";
    return timedOut
      ? new BusinessError("TOOL_TIMEOUT", "等待可用分析槽位时超时。", "请稍后重试或缩小分析范围。")
      : new BusinessError("REQUEST_CANCELLED", "分析请求已被客户端取消。", "如需继续，请重新发起请求。");
  }
}
