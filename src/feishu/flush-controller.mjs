/**
 * Mutual-exclusion, latest-wins coalescing flush controller with dynamic
 * 230020/429 rate-limit backoff and guaranteed final delivery.
 * Adapted from larksuite/openclaw-lark FlushController + card-error patterns.
 */

import { isCardRateLimitError } from './feishu-cards.mjs';

const DEFAULT_MIN_INTERVAL_MS = 600;
const DEFAULT_MAX_BACKOFF_MS = 4_000;
const DEFAULT_FINAL_MAX_RETRIES = 3;
const DEFAULT_FINAL_RETRY_BASE_MS = 500;

export class FlushController {
  #flush;
  #baseMinIntervalMs;
  #currentMinIntervalMs;
  #maxBackoffMs;
  #finalMaxRetries;
  #finalRetryBaseMs;
  #isRateLimitError;
  #onIntermediateError;
  #now;
  #setTimeoutFn;
  #clearTimeoutFn;

  #inFlight = null;
  #finalChain = Promise.resolve();
  #hasPending = false;
  #pendingPayload = undefined;
  #timer = null;
  #sleepTimer = null;
  #sleepCancel = null;
  #lastFlushAt = 0;
  #drainingFinal = false;
  #cancelled = false;

  constructor({
    flush,
    minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    finalMaxRetries = DEFAULT_FINAL_MAX_RETRIES,
    finalRetryBaseMs = DEFAULT_FINAL_RETRY_BASE_MS,
    isRateLimitError = isCardRateLimitError,
    onIntermediateError = () => {},
    now = () => Date.now(),
    setTimeoutFn = (fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle?.unref?.();
      return handle;
    },
    clearTimeoutFn = (handle) => clearTimeout(handle),
  }) {
    if (typeof flush !== 'function') {
      throw new TypeError('FlushController requires a flush function');
    }
    this.#flush = flush;
    this.#baseMinIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.#currentMinIntervalMs = this.#baseMinIntervalMs;
    this.#maxBackoffMs = Math.max(this.#baseMinIntervalMs, Number(maxBackoffMs) || DEFAULT_MAX_BACKOFF_MS);
    this.#finalMaxRetries = Math.max(0, Math.round(Number(finalMaxRetries ?? DEFAULT_FINAL_MAX_RETRIES)));
    this.#finalRetryBaseMs = Math.max(1, Number(finalRetryBaseMs) || DEFAULT_FINAL_RETRY_BASE_MS);
    this.#isRateLimitError = typeof isRateLimitError === 'function' ? isRateLimitError : isCardRateLimitError;
    this.#onIntermediateError = typeof onIntermediateError === 'function' ? onIntermediateError : () => {};
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#setTimeoutFn = setTimeoutFn;
    this.#clearTimeoutFn = clearTimeoutFn;
  }

  get currentMinIntervalMs() {
    return this.#currentMinIntervalMs;
  }

  get isBusy() {
    return this.#inFlight !== null;
  }

  get hasPending() {
    return this.#hasPending;
  }

  schedule(payload) {
    if (this.#cancelled || this.#drainingFinal) return;
    this.#pendingPayload = payload;
    this.#hasPending = true;

    if (this.#inFlight || this.#timer !== null) {
      return;
    }

    const elapsed = this.#lastFlushAt === 0 ? Infinity : this.#now() - this.#lastFlushAt;
    if (elapsed >= this.#currentMinIntervalMs) {
      this.#kick();
    } else {
      const delay = Math.max(0, this.#currentMinIntervalMs - elapsed);
      this.#armTimer(delay);
    }
  }

  #armTimer(delayMs) {
    this.#clearTimer();
    if (this.#cancelled || this.#drainingFinal || !this.#hasPending) return;
    this.#timer = this.#setTimeoutFn(() => {
      this.#timer = null;
      this.#kick();
    }, Math.max(0, delayMs));
  }

  #clearTimer() {
    if (this.#timer !== null) {
      this.#clearTimeoutFn(this.#timer);
      this.#timer = null;
    }
  }

  #kick() {
    if (this.#cancelled || this.#drainingFinal || this.#inFlight || !this.#hasPending) return;
    this.#clearTimer();
    const payload = this.#pendingPayload;
    this.#pendingPayload = undefined;
    this.#hasPending = false;

    const run = (async () => {
      try {
        await this.#flush(payload, { isFinal: false, attempt: 1 });
        this.#lastFlushAt = this.#now();
        if (this.#currentMinIntervalMs > this.#baseMinIntervalMs) {
          this.#currentMinIntervalMs = Math.max(
            this.#baseMinIntervalMs,
            Math.floor(this.#currentMinIntervalMs / 2),
          );
        }
      } catch (error) {
        this.#lastFlushAt = this.#now();
        const rateLimited = Boolean(this.#isRateLimitError(error));
        if (rateLimited) {
          const doubled = this.#currentMinIntervalMs > 0
            ? this.#currentMinIntervalMs * 2
            : Math.max(this.#finalRetryBaseMs, 500);
          this.#currentMinIntervalMs = Math.min(this.#maxBackoffMs, doubled);
        }
        try {
          this.#onIntermediateError(error, { rateLimited, nextIntervalMs: this.#currentMinIntervalMs });
        } catch {
          // ignore error-hook failures
        }
      } finally {
        if (this.#inFlight === run) {
          this.#inFlight = null;
        }
        if (!this.#cancelled && !this.#drainingFinal && this.#hasPending) {
          const elapsed = this.#now() - this.#lastFlushAt;
          if (elapsed >= this.#currentMinIntervalMs) {
            this.#kick();
          } else {
            this.#armTimer(Math.max(0, this.#currentMinIntervalMs - elapsed));
          }
        }
      }
    })();

    this.#inFlight = run;
  }

  #sleep(ms) {
    return new Promise((resolve) => {
      if (this.#cancelled) {
        resolve();
        return;
      }
      const finish = () => {
        if (this.#sleepTimer !== null) {
          this.#clearTimeoutFn(this.#sleepTimer);
          this.#sleepTimer = null;
        }
        this.#sleepCancel = null;
        resolve();
      };
      this.#sleepCancel = finish;
      this.#sleepTimer = this.#setTimeoutFn(finish, Math.max(0, ms));
    });
  }

  /**
   * Discard any armed cooldown timer and pending intermediate payload without
   * cancelling the controller (e.g. when rotating a streaming card).
   */
  clearPending() {
    this.#clearTimer();
    this.#hasPending = false;
    this.#pendingPayload = undefined;
  }

  async waitForInFlight() {
    while (this.#inFlight) {
      await this.#inFlight.catch(() => undefined);
    }
  }

  /**
   * Cancel any pending intermediate timer, wait for any in-flight flush to settle,
   * and guarantee delivery of `payload` (with bounded rate-limit retry + backoff).
   * Concurrent `flushFinal()` callers are strictly serialized via `#finalChain` and `#inFlight`.
   * When called with no arguments (`drain()`), flushes the latest pending payload if any.
   */
  flushFinal(payload, { hasPayload = arguments.length > 0 } = {}) {
    const runSerialized = this.#finalChain.catch(() => undefined).then(() => (
      this.#flushFinalOnce(payload, { hasPayload })
    ));
    this.#finalChain = runSerialized.catch(() => undefined);
    return runSerialized;
  }

  async #flushFinalOnce(payload, { hasPayload }) {
    if (this.#cancelled) return;
    this.#clearTimer();
    const targetPayload = hasPayload
      ? payload
      : (this.#hasPending ? this.#pendingPayload : undefined);
    const shouldSend = hasPayload || this.#hasPending;
    this.#hasPending = false;
    this.#pendingPayload = undefined;
    this.#drainingFinal = true;

    try {
      await this.waitForInFlight();
      if (this.#cancelled || !shouldSend) return;

      const exec = (async () => {
        for (let attempt = 1; attempt <= this.#finalMaxRetries + 1; attempt += 1) {
          if (this.#cancelled) return;
          try {
            await this.#flush(targetPayload, { isFinal: true, attempt });
            this.#lastFlushAt = this.#now();
            this.#currentMinIntervalMs = this.#baseMinIntervalMs;
            return;
          } catch (error) {
            const rateLimited = Boolean(this.#isRateLimitError(error));
            if (!rateLimited || attempt > this.#finalMaxRetries || this.#cancelled) {
              throw error;
            }
            const backoffMs = Math.min(
              this.#maxBackoffMs,
              this.#finalRetryBaseMs * (2 ** (attempt - 1)),
            );
            await this.#sleep(backoffMs);
          }
        }
      })();

      this.#inFlight = exec;
      try {
        await exec;
      } finally {
        if (this.#inFlight === exec) {
          this.#inFlight = null;
        }
      }
    } finally {
      this.#drainingFinal = false;
    }
  }

  async drain() {
    return this.flushFinal(undefined, { hasPayload: false });
  }

  cancel() {
    this.#cancelled = true;
    this.#hasPending = false;
    this.#pendingPayload = undefined;
    this.#clearTimer();
    if (this.#sleepCancel) {
      this.#sleepCancel();
    }
  }

  dispose() {
    this.cancel();
  }
}

export default FlushController;
