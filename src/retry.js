import { ApiError, AuthError, QuotaExceededError } from "./errors.js";

/**
 * Pause execution for the given number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Determine whether an error represents a transient failure safe to retry.
 * @param {any} error
 * @returns {boolean}
 */
export function isRetryableError(error) {
  if (!error) return false;
  if (error instanceof QuotaExceededError || error instanceof AuthError) {
    return false;
  }

  const status = error.status ?? error.code;
  if (status === 429 || (typeof status === "number" && status >= 500 && status < 600)) {
    return true;
  }

  if (error instanceof ApiError) {
    return error.status === 429 || error.status >= 500;
  }

  const networkCodes = new Set([
    "ECONNRESET",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
  ]);
  return networkCodes.has(error.code) || error.name === "FetchError";
}

/**
 * Execute an async operation with exponential backoff for transient failures.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{
 *   maxRetries?: number,
 *   baseDelayMs?: number,
 *   sleepFn?: (ms: number) => Promise<void>
 * }} [options]
 * @returns {Promise<T>}
 */
export async function withRetry(fn, options = {}) {
  const { maxRetries = 3, baseDelayMs = 500, sleepFn = sleep } = options;

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxRetries || !isRetryableError(error)) {
        throw error;
      }

      const retryAfterMs = Number.isFinite(error.retryAfterMs)
        ? error.retryAfterMs
        : 0;
      const exponentialMs = baseDelayMs * 2 ** attempt;
      const delayMs = Math.max(retryAfterMs, exponentialMs);

      attempt += 1;
      await sleepFn(delayMs);
    }
  }
}
