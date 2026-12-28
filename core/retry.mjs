// ---------------------------------------------------------------------------
// Retry policy: bounded per-request timeout, exponential backoff with jitter,
// Retry-After honoured on 429/503, and a hard end-to-end retry deadline.
//
// Split out from the fetch layer so the timing rules are unit-testable with a
// fake clock instead of by waiting real seconds.
// ---------------------------------------------------------------------------

export const RETRY_DEFAULTS = Object.freeze({
  timeoutMs: 20_000,
  maxRetries: 4, // = up to 4 retries AFTER the first attempt
  baseDelayMs: 500,
  maxDelayMs: 20_000,
  // A server may ask us to wait for minutes. We never silently clamp its
  // requested delay into a hot retry loop: if the wait exceeds the remaining
  // budget we fail with a clear retryable error instead.
  maxWaitMs: 120_000,
});

/**
 * Exponential backoff with full jitter, capped.
 * `random` is injectable so tests are deterministic.
 */
export function backoffDelay(attempt, opts = {}, random = Math.random) {
  const { baseDelayMs, maxDelayMs } = { ...RETRY_DEFAULTS, ...opts };
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  // Full jitter: [0, exp]. Cheap and it avoids thundering herds on a shared CDN.
  return Math.floor(random() * exp);
}

/**
 * Parse a Retry-After header. Accepts delta-seconds and an HTTP date.
 * Returns milliseconds, or null when absent/unparseable.
 * `now` is injectable for tests.
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) {
    const secs = parseInt(s, 10);
    return Math.max(0, secs * 1000);
  }
  const when = Date.parse(s);
  if (Number.isNaN(when)) return null;
  return Math.max(0, when - now);
}

/**
 * Decide what to do with a response without touching the network.
 * Pure function: (status, headers) -> action, so tests can drive every branch.
 *
 * Returns { retry: boolean, afterMs: number|null, code?: string }
 */
export function classifyResponse(status, headers = {}, opts = {}) {
  if (status >= 200 && status < 300) return { retry: false, afterMs: null };
  if (status === 429 || status === 503) {
    return { retry: true, afterMs: parseRetryAfter(headers["retry-after"] ?? headers["Retry-After"]) };
  }
  // 5xx (except 503 handled above) and 408 are transient.
  if (status === 408 || (status >= 500 && status < 600)) {
    return { retry: true, afterMs: null };
  }
  // 403 is retried by the caller only after re-detection; not a blind retry.
  return { retry: false, afterMs: null };
}

/** Sleep that wakes immediately when `signal` aborts. */
export function sleepAbortable(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(toAbort());
      return;
    }
    let timer = 0;
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(toAbort());
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, Math.floor(ms)));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Run `fn(attempt)` with the retry policy.
 *
 * fn must throw an error with `.code` (see core/job.mjs ERROR) and optionally
 * `.retryAfterMs`. Aborts propagate immediately.
 *
 * @param {(attempt:number)=>Promise<any>} fn
 * @param {object} [opts]
 */
export async function withRetry(fn, opts = {}) {
  const cfg = { ...RETRY_DEFAULTS, ...opts };
  const sleep = opts.sleep || ((ms) => sleepAbortable(ms, opts.signal));
  const random = opts.random || Math.random;
  const onRetry = opts.onRetry || (() => {});
  const shouldRetry =
    opts.shouldRetry || ((err) => err && (err.retryable === true || err.code === "TIMEOUT" || err.code === "NETWORK"));
  const deadline = Number.isFinite(opts.deadlineMs) ? Date.now() + Math.max(0, opts.deadlineMs) : null;

  let lastErr;
  for (let attempt = 1; attempt <= cfg.maxRetries + 1; attempt++) {
    if (opts.signal && opts.signal.aborted) throw toAbort();
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (opts.signal && opts.signal.aborted) throw err;
      if (attempt > cfg.maxRetries || !shouldRetry(err)) throw err;

      let delay =
        err && typeof err.retryAfterMs === "number" && err.retryAfterMs >= 0
          ? err.retryAfterMs
          : backoffDelay(attempt, cfg, random);
      // A zero Retry-After is legal; avoid a busy loop when the delay was only
      // jitter producing zero.
      if (delay === 0 && err && err.retryAfterMs == null) delay = 1;
      // Retry-After larger than our max wait is a server pause, not a crash:
      // keep the error and let the caller refuse/retry later instead of
      // hammering the server early. The hard deadline is separate and lower.
      if (delay > cfg.maxWaitMs) {
        const e = new Error(`server asked to retry after ${delay}ms (limit ${cfg.maxWaitMs}ms)`);
        e.code = "TIMEOUT";
        e.retryAfterMs = delay;
        e.retryable = true;
        throw e;
      }
      if (deadline != null && Date.now() + delay > deadline) {
        const e = new Error(`retry budget exhausted (next wait ${delay}ms)`);
        e.code = "TIMEOUT";
        e.retryable = true;
        e.cause = err;
        throw e;
      }
      onRetry(attempt, delay, err);
      await sleep(delay);
    }
  }
  throw lastErr;
}

export async function fetchWithTimeout(url, init = {}, timeoutMs = RETRY_DEFAULTS.timeoutMs, fetchImpl = fetch) {
  const ac = new AbortController();
  const outer = init.signal;
  let onOuterAbort;
  if (outer) {
    if (outer.aborted) throw toAbort();
    onOuterAbort = () => ac.abort();
    outer.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  // Cleared the moment the response settles, so it never outlives the request
  // and never keeps a Node test process alive.
  try {
    const res = await fetchImpl(url, { ...init, signal: ac.signal });
    // Expose a way to classify a later body abort as our timeout.
    Object.defineProperty(res, "__classifyAbort", {
      value: (err) => mapAbort(err, ac, outer, timeoutMs),
      enumerable: false,
    });
    return res;
  } catch (err) {
    throw mapAbort(err, ac, outer, timeoutMs);
  } finally {
    clearTimeout(timer);
    if (outer && onOuterAbort) outer.removeEventListener("abort", onOuterAbort);
  }
}

function mapAbort(err, ac, outer, timeoutMs) {
  const externallyAborted = outer && outer.aborted;
  if ((ac.signal.aborted || (err && (err.name === "AbortError" || err.name === "TimeoutError"))) && !externallyAborted) {
    const e = new Error(`request timed out after ${timeoutMs}ms`);
    e.name = "TimeoutError";
    e.code = "TIMEOUT";
    e.retryable = true;
    return e;
  }
  return err;
}

/**
 * Yield a response body as chunks, with a per-read idle ceiling and optional
 * external abort. The timer is cleared as soon as the read settles and is never
 * left pending, so it cannot keep a process alive after the tests finish.
 */
export async function* timedChunks(res, timeoutMs = RETRY_DEFAULTS.timeoutMs, signal = null) {
  const body = res.body;
  if (!body) return;
  const reader = typeof body.getReader === "function" ? body.getReader() : null;
  const iter = reader
    ? null
    : typeof body[Symbol.asyncIterator] === "function"
      ? body[Symbol.asyncIterator]()
      : null;
  if (!reader && !iter) return;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try {
      if (reader) reader.cancel().catch(() => {});
    } catch {
      /* ignore */
    }
  };
  if (signal) {
    if (signal.aborted) throw toAbort();
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    for (;;) {
      if (aborted || (signal && signal.aborted)) throw toAbort();
      const step = await withIdleTimeout(reader ? reader.read() : iter.next(), timeoutMs, () => {
        try {
          reader && reader.cancel();
        } catch {
          /* ignore */
        }
      }, signal);
      if (step.done) return;
      yield step.value;
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    try {
      if (reader) reader.releaseLock?.();
      else iter?.return?.();
    } catch {
      /* ignore */
    }
  }
}

function withIdleTimeout(promise, ms, onTimeout, signal = null) {
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      clearTimeout(t);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const finishReject = (e) => {
      if (done) return;
      done = true;
      cleanup();
      reject(e);
    };
    const onAbort = () => {
      try {
        onTimeout && onTimeout();
      } catch {
        /* ignore */
      }
      finishReject(toAbort());
    };
    const t = setTimeout(() => {
      try {
        onTimeout && onTimeout();
      } catch {
        /* ignore */
      }
      const e = new Error(`body stalled for ${ms}ms`);
      e.name = "TimeoutError";
      e.code = "TIMEOUT";
      e.retryable = true;
      finishReject(e);
    }, ms);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    promise.then(
      (v) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(v);
      },
      (err) => finishReject(err)
    );
  });
}

/** Read a whole response body, with the idle guard and a hard size ceiling. */
export async function readBody(res, limit = 64 * 1024 * 1024, signal = null) {
  try {
    if (res.body && typeof res.body.getReader === "function") {
      const parts = [];
      let total = 0;
      for await (const chunk of timedChunks(res, RETRY_DEFAULTS.timeoutMs, signal)) {
        total += chunk.length;
        if (total > limit) {
          const e = new Error(`response larger than ${limit} bytes`);
          e.code = "UNSUPPORTED_FORMAT";
          throw e;
        }
        parts.push(chunk);
      }
      const out = new Uint8Array(total);
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return out;
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > limit) {
      const e = new Error(`response larger than ${limit} bytes`);
      e.code = "UNSUPPORTED_FORMAT";
      throw e;
    }
    return new Uint8Array(buf);
  } catch (err) {
    throw res.__classifyAbort ? res.__classifyAbort(err) : err;
  }
}

/** Read a whole response body as text, with the same idle guard. */
export async function readText(res, limit = 8 * 1024 * 1024, signal = null) {
  try {
    if (res.body && typeof res.body.getReader === "function") {
      const bytes = await readBody(res, limit, signal);
      return new TextDecoder().decode(bytes);
    }
    const text = await res.text();
    if (text.length > limit) throw new Error(`text larger than ${limit} chars`);
    return text;
  } catch (err) {
    throw res.__classifyAbort ? res.__classifyAbort(err) : err;
  }
}

function toAbort() {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}
