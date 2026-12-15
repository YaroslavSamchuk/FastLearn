const RETRYABLE_TTS_STATUSES = new Set([429, 500, 502, 503, 504]);
const supersededTtsErrors = new WeakSet<object>();

export function createSupersededTtsError(
  message = 'TTS request replaced by a newer request'
): DOMException {
  const err = new DOMException(message, 'AbortError');
  supersededTtsErrors.add(err);
  return err;
}

export function isSupersededTtsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (supersededTtsErrors.has(error)) return true;
  return Boolean((error as { superseded?: unknown }).superseded === true);
}

export function isRetryableTtsStatus(status: number): boolean {
  return RETRYABLE_TTS_STATUSES.has(status);
}

export function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (isSupersededTtsError(error)) return true;
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  return Boolean(
    error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError'
  );
}

export class RetryableTtsError extends Error {
  status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'RetryableTtsError';
    this.status = status;
  }
}

export function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };

    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Retries transient Edge TTS failures (502/503/504/429/network hiccups) with short backoff
 * while cancelling immediately if the caller aborts or the request is superseded.
 */
export async function runWithTransientTtsRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options?: {
    signal?: AbortSignal;
    delaysMs?: readonly number[];
  }
): Promise<T> {
  const signal = options?.signal;
  const delaysMs = options?.delaysMs ?? [180, 450];
  const maxAttempts = delaysMs.length + 1;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    try {
      return await operation(attempt);
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Aborted', 'AbortError');
      }
      if (isAbortLikeError(error, signal) || attempt >= maxAttempts - 1) {
        throw error;
      }

      const status =
        error instanceof RetryableTtsError
          ? error.status
          : typeof (error as { status?: unknown })?.status === 'number'
            ? ((error as { status: number }).status)
            : 0;
      const shouldRetry =
        error instanceof RetryableTtsError ||
        isRetryableTtsStatus(status) ||
        error instanceof TypeError;

      if (!shouldRetry) {
        throw error;
      }

      await waitWithAbort(delaysMs[attempt] ?? 250, signal);
    }
  }

  throw new Error('Unreachable TTS retry state');
}
