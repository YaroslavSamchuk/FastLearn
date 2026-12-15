import { createSupersededTtsError } from './speechRetry.ts';

export const DEFAULT_CLIENT_TTS_WINDOW_MS = 10_000;
export const DEFAULT_CLIENT_TTS_MAX_REQUESTS = 4;

interface PendingQueueEntry {
  cancel: (reason: unknown) => void;
}

/**
 * Client-side per-user TTS limiter (4 requests per 10s) with a 1-slot latest-wins queue.
 * When the quota is exhausted, at most one pending request waits for the next slot;
 * any newer request immediately supersedes the waiting one so accidental selections never queue up.
 */
export class ClientSpeechQueue {
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly nowFn: () => number;
  private timestamps: number[] = [];
  private pending: PendingQueueEntry | null = null;

  constructor(options?: {
    windowMs?: number;
    maxRequests?: number;
    nowFn?: () => number;
  }) {
    this.windowMs = options?.windowMs ?? DEFAULT_CLIENT_TTS_WINDOW_MS;
    this.maxRequests = options?.maxRequests ?? DEFAULT_CLIENT_TTS_MAX_REQUESTS;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
  }

  private dropPending(reason: unknown): void {
    if (!this.pending) return;
    const current = this.pending;
    this.pending = null;
    current.cancel(reason);
  }

  enqueue<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }

    const now = this.nowFn();
    this.prune(now);

    if (this.timestamps.length < this.maxRequests) {
      this.dropPending(createSupersededTtsError());
      this.timestamps.push(now);
      return task();
    }

    // Replace any waiting request in the single queue slot (latest-wins).
    this.dropPending(createSupersededTtsError());

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          globalThis.clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const finishReject = (reason: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(reason);
      };

      const onAbort = () => {
        if (this.pending === entry) {
          this.pending = null;
        }
        finishReject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };

      const entry: PendingQueueEntry = {
        cancel: (reason) => finishReject(reason)
      };
      this.pending = entry;
      signal?.addEventListener('abort', onAbort, { once: true });

      const scheduleNextCheck = () => {
        if (settled) return;
        const currentNow = this.nowFn();
        this.prune(currentNow);
        if (this.pending !== entry) return;

        if (this.timestamps.length < this.maxRequests) {
          this.pending = null;
          settled = true;
          cleanup();
          this.timestamps.push(currentNow);
          Promise.resolve().then(task).then(resolve, reject);
          return;
        }

        const oldestTs = this.timestamps[0] ?? currentNow;
        const waitMs = Math.max(15, oldestTs + this.windowMs - currentNow + 5);
        timer = globalThis.setTimeout(scheduleNextCheck, waitMs);
      };

      const oldestTs = this.timestamps[0] ?? now;
      const initialWaitMs = Math.max(15, oldestTs + this.windowMs - now + 5);
      timer = globalThis.setTimeout(scheduleNextCheck, initialWaitMs);
    });
  }

  snapshot(): { windowRequests: number; maxRequests: number; hasQueued: boolean } {
    this.prune(this.nowFn());
    return {
      windowRequests: this.timestamps.length,
      maxRequests: this.maxRequests,
      hasQueued: this.pending !== null
    };
  }
}

export const defaultClientSpeechQueue = new ClientSpeechQueue();
