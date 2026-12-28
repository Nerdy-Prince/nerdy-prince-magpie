// ---------------------------------------------------------------------------
// Job state machine and error taxonomy.
//
// Every job is persisted and every transition is legal-checked, so a job can
// never silently jump from "downloading" to nothing at all. The panel renders
// states, not guesses.
//
// States (brief section 4):
//   queued -> resolving -> downloading -> verifying -> finalizing -> done
//   with failure exits: failed, paused, interrupted, unsupported
//
// `interrupted` is special: it is written by the reconciler when the extension
// wakes up and finds work that was running when it stopped, and it carries
// on-disk progress so Resume can continue instead of restarting.
// ---------------------------------------------------------------------------

export const STATE = Object.freeze({
  QUEUED: "queued",
  RESOLVING: "resolving",
  DOWNLOADING: "downloading",
  VERIFYING: "verifying",
  FINALIZING: "finalizing",
  DONE: "done",
  FAILED: "failed",
  PAUSED: "paused",
  INTERRUPTED: "interrupted",
  UNSUPPORTED: "unsupported",
});

export const TERMINAL = new Set([STATE.DONE, STATE.FAILED, STATE.UNSUPPORTED]);

/** Every state a job may legally be in. */
export const ALL_STATES = new Set(Object.values(STATE));

// Legal transitions. Anything not listed here is a bug, and `transition()`
// throws rather than storing an impossible state.
const TRANSITIONS = {
  [STATE.QUEUED]: [STATE.RESOLVING, STATE.FAILED, STATE.UNSUPPORTED, STATE.INTERRUPTED, STATE.PAUSED],
  [STATE.RESOLVING]: [STATE.DOWNLOADING, STATE.FAILED, STATE.UNSUPPORTED, STATE.INTERRUPTED, STATE.PAUSED],
  [STATE.DOWNLOADING]: [STATE.VERIFYING, STATE.FINALIZING, STATE.FAILED, STATE.UNSUPPORTED, STATE.INTERRUPTED, STATE.PAUSED],
  [STATE.VERIFYING]: [STATE.FINALIZING, STATE.FAILED, STATE.INTERRUPTED],
  [STATE.FINALIZING]: [STATE.DONE, STATE.FAILED, STATE.INTERRUPTED],
  [STATE.PAUSED]: [STATE.QUEUED, STATE.RESOLVING, STATE.DOWNLOADING, STATE.FAILED, STATE.INTERRUPTED],
  [STATE.INTERRUPTED]: [STATE.QUEUED, STATE.RESOLVING, STATE.DOWNLOADING, STATE.FAILED, STATE.UNSUPPORTED],
  [STATE.DONE]: [],
  [STATE.FAILED]: [STATE.QUEUED, STATE.RESOLVING, STATE.DOWNLOADING],
  [STATE.UNSUPPORTED]: [],
};

export function canTransition(from, to) {
  if (from === to) return true;
  const allowed = TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

/**
 * How many transitions a job remembers.
 *
 * The history exists so a stuck job can be diagnosed from storage alone, and
 * nothing reads further back than the last handful of entries. It is capped
 * because an unbounded log is a storage leak that grows fastest exactly when
 * something is wrong: a job flapping between two states wrote thousands of
 * entries — and rewrote the whole job, per cycle, to chrome.storage.local — in
 * the space of a few seconds.
 */
export const HISTORY_LIMIT = 50;

/**
 * Apply a transition immutably. Records history so a stuck job can be
 * diagnosed from storage alone.
 */
export function transition(job, to, patch = {}) {
  if (!ALL_STATES.has(to)) throw new Error(`unknown job state: ${to}`);
  if (!canTransition(job.state, to)) {
    throw new Error(`illegal transition ${job.state} -> ${to} for job ${job.id}`);
  }
  const now = Date.now();
  const history = [
    ...(job.history || []),
    { state: to, at: now, ...(patch.note ? { note: patch.note } : {}) },
  ];
  return {
    ...job,
    ...patch,
    state: to,
    revision: (Number(job.revision) || 0) + 1,
    updatedAt: now,
    history: history.length > HISTORY_LIMIT ? history.slice(-HISTORY_LIMIT) : history,
  };
}

// ---------------------------------------------------------------------------
// Error taxonomy — every failure carries one of these codes.
// ---------------------------------------------------------------------------

export const ERROR = Object.freeze({
  HTTP_403: "HTTP_403",
  HTTP_404: "HTTP_404",
  HTTP_429: "HTTP_429",
  HTTP_500: "HTTP_500",
  TIMEOUT: "TIMEOUT",
  SEGMENT_MISSING: "SEGMENT_MISSING",
  KEY_FETCH_FAILED: "KEY_FETCH_FAILED",
  VERIFY_FAILED: "VERIFY_FAILED",
  DRM: "DRM",
  LIVE: "LIVE",
  UNSUPPORTED_FORMAT: "UNSUPPORTED_FORMAT",
  RANGE_MISMATCH: "RANGE_MISMATCH",
  NETWORK: "NETWORK",
  CANCELLED: "CANCELLED",
  CAPTURE_FAILED: "CAPTURE_FAILED",
  UNSUPPORTED_LOCAL: "UNSUPPORTED_LOCAL",
});

/** HTTP status -> error code. Unknown statuses fall back to a generic HTTP code. */
export function errorCodeForStatus(status) {
  switch (status) {
    case 403:
    case 401:
      return ERROR.HTTP_403; // 401 behaves the same for our purposes: refresh the URL
    case 404:
      return ERROR.HTTP_404;
    case 410:
      return ERROR.HTTP_404; // 410 Gone = expired signed URL, same recovery path
    case 429:
      return ERROR.HTTP_429;
    case 500:
    case 502:
    case 503:
    case 504:
      return ERROR.HTTP_500;
    default:
      return `HTTP_${status}`;
  }
}

/** Errors that justify re-running detection to obtain fresh signed URLs. */
export function isExpiredUrlError(code) {
  return code === ERROR.HTTP_403 || code === ERROR.HTTP_404;
}

/** Errors worth retrying with exponential backoff. */
export function isRetryable(code) {
  return (
    code === ERROR.NETWORK ||
    code === ERROR.TIMEOUT ||
    code === ERROR.HTTP_429 ||
    code === ERROR.HTTP_500 ||
    code === ERROR.HTTP_403
  );
}

/** Inline failure carrying a taxonomy code straight through the stack. */
export class JobError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = "JobError";
    this.code = code;
    this.details = details;
  }
}

export function toJobError(err) {
  if (err instanceof JobError) return err;
  if (err && err.name === "AbortError") return new JobError(ERROR.TIMEOUT, "request aborted");
  return new JobError(ERROR.NETWORK, (err && err.message) || String(err));
}

// ---------------------------------------------------------------------------
// Job construction
// ---------------------------------------------------------------------------

let counter = 0;

export function newJobId() {
  counter = (counter + 1) % 1_000_000;
  return `j_${Date.now().toString(36)}_${counter.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Create a fresh job in `queued`.
 * @param {object} init
 */
export function createJob(init) {
  const now = Date.now();
  if (!init || !init.itemId) throw new Error("createJob: itemId is required");
  return {
    id: init.id || newJobId(),
    itemId: init.itemId,
    tabId: init.tabId ?? -1,
    pageUrl: init.pageUrl || "",
    url: init.url || "",
    kind: init.kind || "direct",
    title: init.title || "video",
    variant: init.variant || null, // chosen HLS variant {uri,bandwidth,width,height}
    filename: init.filename || "",
    state: STATE.QUEUED,
    error: null, // {code, message, details}
    progress: {
      bytesReceived: 0,
      bytesTotal: 0,
      segmentsDone: 0,
      segmentsTotal: 0,
      percent: 0,
    },
    // Per-segment progress survives restarts; completed segments are never
    // downloaded twice.
    segments: init.segments || {}, // index -> {bytes,done}
    output: null, // {format, size, path?}
    attempts: 0,
    revision: 0,
    createdAt: now,
    updatedAt: now,
    history: [{ state: STATE.QUEUED, at: now }],
  };
}

/** Update the progress snapshot and derived percent. */
export function withProgress(job, patch) {
  const progress = { ...job.progress, ...patch };
  if (progress.segmentsTotal > 0) {
    progress.percent = Math.min(100, Math.round((progress.segmentsDone / progress.segmentsTotal) * 100));
  } else if (progress.bytesTotal > 0) {
    progress.percent = Math.min(100, Math.round((progress.bytesReceived / progress.bytesTotal) * 100));
  } else {
    progress.percent = 0;
  }
  return { ...job, progress, updatedAt: Date.now() };
}

/** Mark a failure with a taxonomy code, moving to `failed` or `unsupported`. */
export function fail(job, code, message, details = {}) {
  const target = code === ERROR.DRM || code === ERROR.LIVE ? STATE.UNSUPPORTED : STATE.FAILED;
  return transition(job, target, {
    error: { code, message: message || code, details },
    note: `${code}: ${message || ""}`.trim(),
  });
}
