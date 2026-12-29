// ---------------------------------------------------------------------------
// Download engine.
//
// Runs in the extension's OFFSCREEN document (and, unchanged, in Node during
// the acceptance tests). It owns no UI state: what it knows arrives in a plan,
// and what it learns leaves through callbacks.
//
// Rules that come straight from the brief:
//  * Segments stream into storage as they arrive — a whole video never lives
//    in memory.
//  * Up to N segments are fetched in parallel but written in index order.
//  * Attachments (EXT-X-MAP init segment, AES key) are fetched once.
//  * A segment already marked complete is never fetched again: that is what
//    makes Resume cheap after an interruption.
//  * Every failure exits with a taxonomy code, never silently.
//
// `store` abstracts the output sink so the same code writes to OPFS in the
// extension and to disk in Node:
//   store.open(name) -> handle
//   handle: { write(writeId, offset, bytes), append(bytes), size, close() }
// `writeId` may be a segment index (HLS) or "direct" (single stream). The sink
// decides how to place writes; it never learns what a "segment" means.
// ---------------------------------------------------------------------------

import { parsePlaylist, classifyCodecs, trackKind, defaultAudioRendition, isAudioRenditionUrl, TRACK } from "./hls.mjs";
import { pickBestVariant, hlsDrmReasons } from "./classify.mjs";
import { segmentIv, decryptAes128 } from "./crypto.mjs";
import { verifyOutput } from "./verify.mjs";
import { errorCodeForStatus, ERROR, JobError } from "./job.mjs";
import { fetchWithTimeout, RETRY_DEFAULTS, readBody, readText, timedChunks, sleepAbortable, parseRetryAfter } from "./retry.mjs";
import { muxTracks, extractSamples, parseTracks, HANDLER } from "./mp4.mjs";



// ---------------------------------------------------------------------------
// HTTP with the brief's retry policy
// ---------------------------------------------------------------------------

/**
 * Fetch with a hard timeout, up to `maxRetries` retries, exponential backoff
 * with jitter, and Retry-After honoured on 429/503.
 *
 * @param {string} url
 * @param {object} opts { maxRetries, timeoutMs, baseDelayMs, random, sleep,
 *                        signal, headers, onRetry, fetchImpl }
 * @returns {Promise<Response>} a successful response
 * @throws {JobError} with a taxonomy code
 */
export async function request(url, opts = {}) {
  const cfg = {
    maxRetries: opts.maxRetries ?? RETRY_DEFAULTS.maxRetries,
    timeoutMs: opts.timeoutMs ?? RETRY_DEFAULTS.timeoutMs,
    baseDelayMs: opts.baseDelayMs ?? RETRY_DEFAULTS.baseDelayMs,
    maxDelayMs: opts.maxDelayMs ?? RETRY_DEFAULTS.maxDelayMs,
    maxWaitMs: opts.maxWaitMs ?? RETRY_DEFAULTS.maxWaitMs,
    deadlineMs: opts.deadlineMs,
    random: opts.random || Math.random,
    sleepImpl: opts.sleep,
    signal: opts.signal,
    headers: opts.headers || {},
    onRetry: opts.onRetry || (() => {}),
    fetchImpl: opts.fetchImpl || fetch,
  };
  const deadline = Number.isFinite(cfg.deadlineMs) ? Date.now() + Math.max(0, cfg.deadlineMs) : null;
  const pause = async (ms) => {
    if (cfg.signal && cfg.signal.aborted) throw cancelled();
    if (ms > cfg.maxWaitMs) {
      throw new JobError(ERROR.TIMEOUT, `server asked to retry after ${ms}ms (retry limit ${cfg.maxWaitMs}ms)`, {
        url,
        retryAfterMs: ms,
      });
    }
    if (deadline != null && Date.now() + ms > deadline) {
      throw new JobError(ERROR.TIMEOUT, `retry budget exhausted before next attempt (${ms}ms)`, { url });
    }
    if (cfg.sleepImpl) {
      const pending = Promise.resolve(cfg.sleepImpl(ms));
      if (cfg.signal) {
        // Even when a test injects a sleep, an abort must interrupt it.
        await Promise.race([
          pending,
          new Promise((_, rej) => {
            if (cfg.signal.aborted) rej(cancelled());
            else cfg.signal.addEventListener("abort", () => rej(cancelled()), { once: true });
          }),
        ]);
      } else {
        await pending;
      }
    } else {
      try {
        await sleepAbortable(ms, cfg.signal);
      } catch (e) {
        if (cfg.signal && cfg.signal.aborted) throw cancelled();
        throw e;
      }
    }
  };

  for (let attempt = 1; ; attempt++) {
    if (cfg.signal && cfg.signal.aborted) throw cancelled();

    let res;
    try {
      res = await fetchWithTimeout(
        url,
        { method: "GET", headers: cfg.headers, cache: "no-store", signal: cfg.signal },
        cfg.timeoutMs,
        cfg.fetchImpl
      );
    } catch (e) {
      const externallyAborted = cfg.signal && cfg.signal.aborted;
      if (externallyAborted) throw cancelled();
      const timedOut = e && (e.code === ERROR.TIMEOUT || e.name === "TimeoutError" || e.name === "AbortError");
      const err = timedOut
        ? new JobError(ERROR.TIMEOUT, `timed out after ${cfg.timeoutMs}ms`, { url })
        : new JobError(ERROR.NETWORK, `network error: ${(e && e.message) || e}`, { url });
      if (attempt > cfg.maxRetries) throw err;
      const delay = backoff(cfg, attempt);
      cfg.onRetry(attempt, delay, err.code);
      await pause(delay);
      continue;
    }

    if (res.ok) return res;

    // Discard the unread error body so the connection can be reused / closed.
    try {
      if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
    } catch {
      /* ignore */
    }

    const code = errorCodeForStatus(res.status);
    const err = new JobError(code, `HTTP ${res.status} for ${url}`, { url, status: res.status });

    // Retry-After is authoritative on 429/503 when present. A very long server
    // wait is refused explicitly instead of being clamped down into a spam loop.
    let delay = null;
    if (res.status === 429 || res.status === 503) {
      const ra = parseRetryAfter(res.headers.get("retry-after"));
      if (ra != null) delay = ra;
    }

    const transient = res.status === 408 || res.status === 429 || (res.status >= 500 && res.status < 600);
    if (!transient || attempt > cfg.maxRetries) throw err;

    const wait = delay != null ? delay : backoff(cfg, attempt);
    cfg.onRetry(attempt, wait, code);
    await pause(wait);
  }
}

function cancelled() {
  const e = new JobError(ERROR.CANCELLED, "cancelled");
  e.name = "AbortError";
  return e;
}

function backoff(cfg, attempt) {
  const cap = Math.min(RETRY_DEFAULTS.maxDelayMs, cfg.baseDelayMs * 2 ** (attempt - 1));
  return Math.max(1, Math.floor(cfg.random() * cap));
}

/** Read a whole body, enforcing a sane ceiling so a wrong URL cannot OOM us. */
async function readAll(res, limit = 64 * 1024 * 1024, signal = null) {
  try {
    return await readBody(res, limit, signal);
  } catch (e) {
    if (e && e.code === "UNSUPPORTED_FORMAT") throw new JobError(ERROR.UNSUPPORTED_FORMAT, e.message);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// HLS: resolve a playlist into an executable plan
// ---------------------------------------------------------------------------

/**
 * Resolve an HLS playlist into an executable plan.
 *
 * The plan describes CONTAINERS (`format`: mp4 = fMP4, ts = MPEG-TS) and
 * CONTENT (`kind`: video | audio) separately, because they are independent: an
 * audio-only fMP4 stream is an mp4 container holding no video, and mislabeling
 * it is what makes a finished download look broken in the panel.
 *
 * A master that keeps its audio in a separate rendition group yields a plan
 * with `audio` set. Both tracks are then downloaded and remuxed into one file.
 * A master whose variant already carries audio yields a single track and is
 * written through byte-for-byte, exactly as before.
 *
 * Live playlists (no EXT-X-ENDLIST) no longer fail here: the plan carries
 * `live: true` and the caller decides between recording and refusing.
 *
 * @returns {Promise<object>} plan
 * @throws {JobError} DRM | UNSUPPORTED_FORMAT | HTTP_* | KEY_FETCH_FAILED
 */
export async function resolveHls(playlistUrl, opts = {}) {
  const text = (u) => request(u, opts).then((r) => readText(r, 8 * 1024 * 1024, opts.signal));

  const firstText = await text(playlistUrl);
  const first = parsePlaylist(firstText, playlistUrl);

  // A media playlist on its own: it is its own variant, with no master to
  // consult for codecs, so what it holds is decided from the bytes at the end.
  if (first.type !== "master") {
    // A standalone media playlist whose URL names an audio rendition
    // (`/pl/mp4a/128000/x.m3u8`, `audio.m3u8`, ...) is an audio track, not a
    // broken video: label it as audio so it is saved as `.m4a`, not a
    // picture-less `.mp4`.
    const hinted = isAudioRenditionUrl(playlistUrl) ? TRACK.AUDIO : null;
    return finishPlan({ variant: null, master: null, media: first, kind: hinted, opts });
  }

  if (!first.variants.length) {
    throw new JobError(ERROR.UNSUPPORTED_FORMAT, "master playlist declares no variants");
  }

  // Check the master's own DRM markers before spending a request elsewhere.
  const masterDrm = hlsDrmReasons(first);
  if (masterDrm.length) throw new JobError(ERROR.DRM, `unsupported: DRM (${masterDrm.join("; ")})`, { reasons: masterDrm });

  const kind = trackKind(first);
  const variant = opts.variant
    ? matchVariant(first.variants, opts.variant) || pickBestVariant(first.variants)
    : pickBestVariant(first.variants);

  const media = parsePlaylist(await text(variant.uri), variant.uri);
  if (media.type === "master") {
    throw new JobError(ERROR.UNSUPPORTED_FORMAT, "nested master playlists are not supported");
  }

  // A separate audio rendition is worth a second track whenever the chosen
  // variant names an AUDIO group that resolves to a usable rendition.
  //
  // The AUDIO attribute is the authoritative signal: per the HLS spec, a variant
  // that references an audio group carries *video only* in its media playlist,
  // and the soundtrack lives in the rendition. The previous rule instead waited
  // for a video-only CODECS string (`avc1...` with no `mp4a...`), but real CDNs
  // routinely list BOTH codecs on the variant even while demuxing the audio —
  // so on exactly the streams that need a remux the audio rendition was skipped,
  // the plan stayed single-track, and the finished download was a silent MP4.
  //
  // Trust the attribute, and fall back to the CODECS hint only to decide whether
  // a *missing* rendition is surprising. `defaultAudioRendition` returns null
  // when the group has no rendition with a URI (in-band audio), which is the one
  // case where the variant really does carry its own audio.
  let audioMedia = null;
  let audioVariant = null;
  if (kind !== TRACK.AUDIO) {
    const codecs = classifyCodecs(variant.codecs);
    const rendition = variant.audioGroup ? defaultAudioRendition(first, variant) : null;
    const splitAudio = !!rendition || codecs.videoOnly;
    if (splitAudio) {
      const chosen = rendition || defaultAudioRendition(first, variant);
      if (chosen) {
        const parsed = parsePlaylist(await text(chosen.uri), chosen.uri);
        if (parsed.type === "master") {
          throw new JobError(ERROR.UNSUPPORTED_FORMAT, "nested master playlists are not supported");
        }
        audioMedia = parsed;
        audioVariant = chosen;
      }
    }
  }

  return finishPlan({ variant, master: first, media, audioMedia, audioVariant, kind, opts });
}

/**
 * Shared tail: DRM/shape checks, key fetching, plan assembly.
 * Kept in one place so the master, media and audio routes cannot drift apart.
 */
async function finishPlan({ variant, master, media, audioMedia = null, audioVariant = null, kind = null, opts = {} }) {
  // Some live encoders publish the playlist before the first complete segment.
  // Only wait for a live recording, never an empty VOD or an invalid response.
  for (const track of [media, audioMedia]) {
    if (!track) continue;
    for (let retry = 0; opts.waitForLive && track.isLive && !track.segments.length && track.targetDuration > 0 && retry < 5; retry++) {
      await (opts.sleep || sleepAbortable)(pollDelay(track), opts.signal);
      const response = await request(track.url, opts);
      const next = parsePlaylist(await readText(response, 8 * 1024 * 1024, opts.signal), track.url);
      if (next.type !== "media") throw new JobError(ERROR.UNSUPPORTED_FORMAT, "unexpected live master");
      Object.assign(track, next);
    }
    if (!track.segments.length) {
      if (opts.waitForLive && track.isLive) throw new JobError(ERROR.TIMEOUT, "no complete live segment yet");
      throw new JobError(ERROR.UNSUPPORTED_FORMAT, "playlist contains no segments");
    }
  }
  if (media.segments.some((s) => s.byteRange)) {
    throw new JobError(ERROR.UNSUPPORTED_FORMAT, "unsupported: EXT-X-BYTERANGE playlists");
  }
  if (audioMedia && audioMedia.segments.some((s) => s.byteRange)) {
    throw new JobError(ERROR.UNSUPPORTED_FORMAT, "unsupported: EXT-X-BYTERANGE playlists");
  }

  const drm = hlsDrmReasons(media);
  if (drm.length) throw new JobError(ERROR.DRM, `unsupported: DRM (${drm.join("; ")})`, { reasons: drm });
  if (audioMedia) {
    const adrm = hlsDrmReasons(audioMedia);
    if (adrm.length) throw new JobError(ERROR.DRM, `unsupported: DRM (${adrm.join("; ")})`, { reasons: adrm });
  }

  // The declared kind is a hint; a media playlist that arrived on its own has
  // no codecs to read. True detection happens on the first byte of output.
  const sourceKind = kind || (variant ? trackKind(master) : null) || TRACK.UNKNOWN;

  const keyBytes = await fetchKeys([media, audioMedia].filter(Boolean), opts);

  const videoTrack = buildTrack(media, keyBytes);
  const plan = {
    variant,
    master,
    media,
    mediaUrl: media.url,
    kind: sourceKind === TRACK.AUDIO ? "audio" : "video",
    live: !!media.isLive,
    init: videoTrack.init,
    keyBytes,
    segments: videoTrack.segments,
    format: videoTrack.format,
    duration: media.duration,
  };

  if (audioMedia) {
    const at = buildTrack(audioMedia, keyBytes);
    plan.audio = {
      mediaUrl: audioMedia.url,
      variant: audioVariant,
      init: at.init,
      segments: at.segments,
      format: at.format,
      duration: audioMedia.duration,
      kind: "audio",
    };
    // Two TS tracks cannot be remuxed without re-encoding, and the video track
    // is the one worth keeping, so say so plainly instead of shipping a file
    // that silently lost its audio.
    plan.mergeable = videoTrack.format === "mp4" && at.format === "mp4";
  }

  return plan;
}

function buildTrack(media, keyBytes) {
  const initUrl = media.segments[0].map || null;
  return {
    init: initUrl ? [initUrl] : [],
    segments: media.segments.map((s) => ({
      index: s.index,
      sequence: s.sequence,
      uri: s.uri,
      duration: s.duration,
      key: s.key,
    })),
    format: initUrl ? "mp4" : "ts",
    keyBytes,
  };
}

/** Fetch each distinct AES-128 key exactly once, across every track. */
async function fetchKeys(playlists, opts) {
  const keyUris = [...new Set(playlists.flatMap((p) => p.segments.map((s) => s.key && s.key.uri).filter(Boolean)))];
  const keyBytes = {};
  for (const ku of keyUris) {
    if (keyBytes[ku]) continue;
    let buf;
    try {
      buf = await readAll(await request(ku, opts), 1024, opts.signal);
    } catch (e) {
      const msg = e instanceof JobError ? e.message : (e && e.message) || String(e);
      throw new JobError(ERROR.KEY_FETCH_FAILED, `key fetch failed: ${msg}`, { url: ku, cause: e && e.code });
    }
    if (buf.length < 16) {
      throw new JobError(ERROR.KEY_FETCH_FAILED, `key at ${ku} is ${buf.length} bytes, need 16`, { url: ku });
    }
    keyBytes[ku] = buf.slice(0, 16);
  }
  return keyBytes;
}

/** The file extension and MIME type a finished plan must be saved under. */
export function outputExt(format, kind) {
  if (format === "ts") return "ts";
  if (format === "webm") return "webm";
  if (format === "mkv") return "mkv";
  return kind === "audio" ? "m4a" : "mp4";
}

export function outputMime(format, kind) {
  if (format === "ts") return "video/mp2t";
  if (format === "webm") return "video/webm";
  if (format === "mkv") return "video/x-matroska";
  return kind === "audio" ? "audio/mp4" : "video/mp4";
}

/**
 * MIME type for a finished file, keyed on the extension it will be saved with.
 *
 * `chrome.downloads` uses this to pick the handler, so a wrong type turns a
 * playable file into a download that opens in the wrong application. Anything
 * we do not recognise is handed over as opaque bytes rather than mislabelled.
 */
const MIME_BY_EXT = Object.freeze({
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  ts: "video/mp2t",
  flv: "video/x-flv",
  ogv: "video/ogg",
  "3gp": "video/3gpp",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  flac: "audio/flac",
});

export function mimeForExt(ext) {
  return MIME_BY_EXT[String(ext || "").toLowerCase().replace(/^\./, "")] || "application/octet-stream";
}

function matchVariant(variants, wanted) {
  if (!wanted) return null;
  if (typeof wanted === "string") {
    return variants.find((v) => v.uri === wanted) || null;
  }
  return (
    variants.find((v) => wanted.uri && v.uri === wanted.uri) ||
    variants.find((v) => wanted.bandwidth != null && v.bandwidth === wanted.bandwidth) ||
    null
  );
}

/**
 * Segment indices the output file itself says it holds.
 *
 * The engine appends in index order, so the store's recorded write order is a
 * prefix of the stream. `onSegment` reaches the job record through the service
 * worker, which can be torn down between a segment landing on disk and its
 * counter being stored — the file is then ahead of the job record, and
 * re-downloading that segment would append a second copy of it.
 *
 * @param {object} handle an open store handle
 * @returns {Set<number>} indices already written, in any recorded form
 */
function recordedIds(handle) {
  const out = new Set();
  const seq = handle.sequence;
  if (!Array.isArray(seq)) return out;
  for (const id of seq) if (Number.isInteger(id)) out.add(id);
  return out;
}

/**
 * Execute an HLS plan into `store`.
 *
 * Progress semantics: `onSegment(index)` fires once per segment whose bytes
 * are durably in the output, in index order. It is the unit of resume: record
 * it, and a resumed run skips those indices.
 *
 * @param {object} plan
 * @param {object} store
 * @param {string} name
 * @param {object} opts { concurrency, isComplete(index), onSegment(index),
 *                        onProgress(done,total,bytes), requestOpts, signal }
 */
export async function runHls(plan, store, name, opts = {}) {
  const handle = await store.open(name);
  const total = plan.segments.length;
  const concurrency = Math.max(1, Math.min(8, opts.concurrency || 4));
  const isComplete = opts.isComplete || (() => false);
  const onSegment = opts.onSegment || (() => {});
  const onProgress = opts.onProgress || (() => {});
  const reqOpts = { ...(opts.requestOpts || {}), signal: opts.signal };

  try {
    // A write the process did not survive can leave part of a segment behind.
    // It belongs to no index, no re-fetch can complete it, and the next segment
    // appended after it would splice two halves of different segments together,
    // so the file is cut back to the last write the store recorded first.
    if (handle.unrecordedBytes > 0 && typeof handle.truncateTo === "function") {
      await handle.truncateTo(handle.recordedSize);
    }

    // 1. Attachments first, in order, before any segment.
    //
    // A resumed job has already written its init segment. Writing it again
    // would prepend a second copy and corrupt an fMP4 output, so a store that
    // can report what it holds is asked first.
    for (const u of plan.init) {
      const id = `init:${u}`;
      if (typeof handle.hasWrite === "function" && (await handle.hasWrite(id))) continue;
      const buf = await readAll(await request(u, reqOpts), 64 * 1024 * 1024, reqOpts.signal);
      await handle.writeAttachment(id, buf);
    }

    // 2. Segment pool. Fetchers run ahead; writers run strictly in index order.
    const ready = new Map(); // index -> Uint8Array
    let nextFetch = 0;
    let nextWrite = 0;
    let doneSegments = 0;

    const skip = new Set(plan.segments.filter((s) => isComplete(s.index)).map((s) => s.index));
    // The file is the authority on what is already downloaded, not only the
    // job's persisted counter: a segment can land on disk a moment before its
    // progress report is stored, and re-fetching it would double it.
    for (const i of recordedIds(handle)) skip.add(i);

    // One writer at a time: several fetch workers call flush() concurrently
    // when segments finish out of order. Two interleaved writers could call
    // handle.write() for adjacent segments at the same moment and race the
    // store offset, so the second caller simply lets the active flush drain
    // the newly-ready entries.
    let flushing = false;
    const flush = async () => {
      if (flushing) return;
      flushing = true;
      try {
        while (nextWrite < total) {
          if (skip.has(nextWrite)) {
            nextWrite++;
            doneSegments++;
            onProgress(doneSegments, total, handle.size);
            continue;
          }
          if (!ready.has(nextWrite)) return;
          const buf = ready.get(nextWrite);
          ready.delete(nextWrite);
          await handle.write(nextWrite, buf);
          nextWrite++;
          doneSegments++;
          onSegment(nextWrite - 1);
          onProgress(doneSegments, total, handle.size);
        }
      } finally {
        flushing = false;
      }
    };

    const fetchOne = (seg) => fetchSegment(seg, plan.keyBytes, reqOpts);

    let fatal = null;
    const worker = async () => {
      for (;;) {
        if (fatal) return;
        if (opts.signal && opts.signal.aborted) throw cancelled();
        const i = nextFetch++;
        if (i >= total) return;
        if (skip.has(i)) continue;
        try {
          const buf = await fetchOne(plan.segments[i]);
          ready.set(i, buf);
          await flush();
        } catch (err) {
          // Stop the whole pool on the first failure. Without this every worker
          // drained its remaining queue before Promise.allSettled surfaced the
          // error, so a dead stream wasted dozens of requests and time to fail.
          fatal = err;
          throw err;
        }
      }
    };

    const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, total) }, worker));
    // Drain anything the pool finished out of order before a failure.
    await flush();

    const rejected = results.find((r) => r.status === "rejected");
    if (rejected) {
      return {
        ok: false,
        error: rejected.reason,
        bytesWritten: handle.size,
        segmentsDone: doneSegments,
        total,
      };
    }

    return { ok: true, bytesWritten: handle.size, segmentsDone: doneSegments, total, format: plan.format };
  } finally {
    await handle.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Live HLS: record instead of refusing
// ---------------------------------------------------------------------------

/**
 * Record a live HLS stream by re-reading its media playlist.
 *
 * A live playlist is a sliding window: segments appear, and older ones drop off
 * the front while EXT-X-MEDIA-SEQUENCE advances. Media sequence numbers are
 * therefore the identity of a segment — never its position in the list — and
 * that is what makes this loop safe to run for hours without writing a segment
 * twice or missing one that shifted.
 *
 * Stops on any of: EXT-X-ENDLIST (the stream ended), `signal` abort, the
 * recorded-duration cap, the byte cap, or the wall-clock cap. All of those are
 * ordinary endings, not failures, so the caller always gets `ok: true` with the
 * bytes it managed to record.
 *
 * @param {object} plan from resolveHls, with live: true
 * @param {object} opts { signal, requestOpts, onProgress, onSegment,
 *                        maxDurationSec, maxBytes, maxMs, pollIntervalMs }
 */
export async function runLive(plan, store, name, opts = {}) {
  const handle = await store.open(name);
  const reqOpts = { ...(opts.requestOpts || {}), signal: opts.signal };
  const onProgress = opts.onProgress || (() => {});
  const onSegment = opts.onSegment || (() => {});
  const keyBytes = { ...plan.keyBytes };

  const maxDurationSec = opts.maxDurationSec > 0 ? opts.maxDurationSec : 0;
  const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : 0;
  const maxMs = opts.maxMs > 0 ? opts.maxMs : 6 * 60 * 60 * 1000;

  // An explicit, positive poll interval wins; anything else (0, negative, or
  // absent — the documented "engine default") follows the playlist's own
  // target duration. `?? pollDelay(media)` looked right but `0 ?? x` is `0`, so
  // the shipped default (`pollIntervalMs: 0`) made `sleep(0)` a hot loop: the
  // playlist was re-read ~250 times a second, the recorder pinned a core, and
  // an abort arriving mid-poll escaped as a thrown AbortError instead of the
  // ordinary "aborted" stop the caller expects.
  const fixedPoll = Number.isFinite(opts.pollIntervalMs) && opts.pollIntervalMs > 0 ? opts.pollIntervalMs : 0;

  let lastSeq = -1;
  let gaps = 0;
  let expired = 0;
  let empty = 0;
  let written = 0;
  let recorded = 0;
  let stopReason = "unknown";
  const attachmentsDone = new Set();
  const started = Date.now();

  try {
    windows: for (;;) {
      if (opts.signal && opts.signal.aborted) {
        stopReason = "aborted";
        break;
      }

      // Re-reading every pass is the point: the playlist is the only source of
      // truth about what exists right now. A stop arriving here is an ordinary
      // ending, not a failure: read it as such instead of letting the abort
      // escape as a thrown error out of the whole recording.
      let text;
      try {
        text = await request(plan.mediaUrl, reqOpts).then((r) => readText(r, 8 * 1024 * 1024, reqOpts.signal));
      } catch (err) {
        if (opts.signal && opts.signal.aborted) {
          stopReason = "aborted";
          break;
        }
        throw err;
      }
      const media = parsePlaylist(text, plan.mediaUrl);
      if (media.type !== "media" || media.segments.some(seg => seg.byteRange)) {
        throw new JobError(ERROR.UNSUPPORTED_FORMAT, "unexpected live playlist format");
      }
      if (hlsDrmReasons(media).length) throw new JobError(ERROR.DRM, "unsupported live DRM");
      if (media.segments.length && media.mediaSequence < lastSeq - (media.segments.length + 1)) {
        throw new JobError(ERROR.RANGE_MISMATCH, "live playlist moved backwards");
      }
      if (!media.segments.length) {
        if (!media.isLive) {
          stopReason = "endlist";
          break;
        }
        if (++empty > 5) throw new JobError(ERROR.TIMEOUT, "empty live window");
        await sleepAbortable(fixedPoll || pollDelay(media), opts.signal);
        continue;
      }

      // The init segment is written before the first media segment, and once.
      const initUrl = media.segments[0].map || null;
      if (initUrl && !attachmentsDone.has(initUrl)) {
        const id = `init:${initUrl}`;
        if (!(typeof handle.hasWrite === "function" && (await handle.hasWrite(id)))) {
          await handle.writeAttachment(id, await readAll(await request(initUrl, reqOpts), 64 * 1024 * 1024, reqOpts.signal));
        }
        attachmentsDone.add(initUrl);
      }

      empty = 0;
      for (const seg of media.segments) {
        if (seg.sequence <= lastSeq) continue;
        if (opts.signal && opts.signal.aborted) {
          stopReason = "aborted";
          break;
        }

        // A key that rotates mid-stream is fetched the first time it is seen.
        if (seg.key && seg.key.method === "AES-128" && !keyBytes[seg.key.uri]) {
          const kb = await readAll(await request(seg.key.uri, reqOpts), 1024, reqOpts.signal);
          if (kb.length < 16) throw new JobError(ERROR.KEY_FETCH_FAILED, `key at ${seg.key.uri} is ${kb.length} bytes, need 16`);
          keyBytes[seg.key.uri] = kb.slice(0, 16);
        }

        let buf;
        try {
          buf = await fetchSegment(seg, keyBytes, reqOpts);
        } catch (err) {
          // A sliding playlist can lose its oldest segment between GETs.
          // Re-read the window, never blindly skip or retry a permanent error.
          if (!media.isLive || ![404, 410].includes(err.details?.status) || ++expired > 3) throw err;
          await sleepAbortable(fixedPoll || pollDelay(media), opts.signal);
          continue windows;
        }
        await handle.append(buf);
        if (lastSeq >= 0 && seg.sequence > lastSeq + 1) gaps++;
        lastSeq = seg.sequence;
        expired = 0;
        written++;
        recorded += seg.duration || 0;
        onSegment(written - 1);
        onProgress(written, 0, handle.size, recorded);
      }

      // ENDLIST means the stream is over: everything that exists is now ours.
      if (!media.isLive) {
        stopReason = "endlist";
        break;
      }
      if (maxDurationSec && recorded >= maxDurationSec) {
        stopReason = "maxDuration";
        break;
      }
      if (maxBytes && handle.size >= maxBytes) {
        stopReason = "maxBytes";
        break;
      }
      if (Date.now() - started >= maxMs) {
        stopReason = "maxMs";
        break;
      }

      await sleepAbortable(fixedPoll || pollDelay(media), opts.signal);
    }

  } catch (err) {
    // Stop during a pending body read or poll still saves complete segments.
    if (!opts.signal?.aborted || !(err.name === "AbortError" || [ERROR.CANCELLED, ERROR.TIMEOUT].includes(err.code))) throw err;
    stopReason = "aborted";
  } finally {
    await handle.close();
  }
  if (!written) throw new JobError(ERROR.SEGMENT_MISSING, "no complete live segments recorded");
  return {
    ok: true, bytesWritten: handle.size, segmentsDone: written, total: written,
    format: plan.format, live: true, recordedSec: recorded, sequenceGaps: gaps, stopReason,
  };
}

/** Poll a bit faster than the target duration, so a segment is rarely missed. */
function pollDelay(media) {
  const target = media.targetDuration || media.duration / Math.max(1, media.segments.length) || 6;
  return Math.max(500, Math.min(10_000, Math.round((target * 1000) / 2)));
}

/** One segment, decrypted if the playlist asked for it. Shared by both runners. */
async function fetchSegment(seg, keyBytes, reqOpts) {
  let buf = await readAll(await request(seg.uri, reqOpts), 64 * 1024 * 1024, reqOpts.signal);
  if (!seg.key) return buf;
  if (seg.key.method !== "AES-128") {
    throw new JobError(ERROR.DRM, `unsupported: DRM (METHOD=${seg.key.method})`);
  }
  const key = keyBytes[seg.key.uri];
  if (!key) throw new JobError(ERROR.KEY_FETCH_FAILED, "segment key was never fetched");
  try {
    return await decryptAes128(buf, key, segmentIv(seg.key.iv, seg.sequence));
  } catch (e) {
    throw new JobError(ERROR.KEY_FETCH_FAILED, `AES-128 decrypt failed: ${(e && e.message) || e}`, { index: seg.index });
  }
}

// ---------------------------------------------------------------------------
// Two tracks -> one file
// ---------------------------------------------------------------------------

/**
 * Download a plan whose audio lives in a separate rendition, then remux the two
 * fMP4 tracks into a single playable MP4.
 *
 * The merge is a pure-JS container rewrite (`core/mp4.mjs`): coded samples are
 * copied verbatim, so there is no re-encode and no quality loss. It is only
 * attempted for two fMP4 tracks — MPEG-TS cannot be rewritten without decoding,
 * and quietly shipping a file that lost its audio would be worse than saying so.
 *
 * Progress is reported as (track, segmentIndex), where `track` is "video" or
 * "audio", so a resume can key on both indices independently. A single-track
 * plan reports ("video", i) — the track label is always present, so a caller
 * never has to guess which argument holds the index.
 *
 * @returns {Promise<object>} the same result shape as runHls, plus `merged`
 */
export async function runMerged(plan, store, name, opts = {}) {
  // A caller written against the single-track signature takes (i) only; one
  // written for a split plan takes (track, i). Arity decides which, so the
  // index can never silently slip into the track position.
  const wantsTrack = (fn) => typeof fn === "function" && fn.length >= 2;
  const optsFor = (track) => {
    const wrap = (fn, apply) =>
      typeof fn !== "function" ? fn : wantsTrack(fn) ? (...a) => fn(track, ...a) : (...a) => fn(...a);
    return {
      ...opts,
      isComplete: opts.isComplete ? (i) => (wantsTrack(opts.isComplete) ? opts.isComplete(track, i) : opts.isComplete(i)) : undefined,
      onSegment: wrap(opts.onSegment),
      onProgress: wrap(opts.onProgress),
    };
  };

  const audio = plan.audio;
  if (!audio) return runHls(plan, store, name, optsFor("video"));

  const vName = `${name}.v`;
  const aName = `${name}.a`;

  if (!plan.mergeable) {
    // Keep the video track: it is the one that carries the picture, and the
    // caller is told the audio was left behind rather than discovering it.
    const res = await runHls(plan, store, vName, optsFor("video"));
    if (!res.ok) return res;
    const moved = await promote(store, vName, name);
    return {
      ...moved,
      segmentsDone: res.segmentsDone,
      total: res.total,
      format: res.format,
      mergeSkipped: plan.mergeSkipReason || "ts-tracks",
    };
  }

  const vres = await runHls({ ...plan, audio: undefined }, store, vName, optsFor("video"));
  if (!vres.ok) return vres;

  // Guard against a master that declares an AUDIO group while its variant's
  // media playlist still carries the soundtrack in-band. Merging in that case
  // would put TWO audio tracks in the file — one of them silent padding — so
  // the already-complete video track is kept as it is.
  //
  // Only the HEAD is read: for a fragmented MP4 (every split-audio plan here)
  // the `ftyp`+`moov` sit at the very front, so a bounded window answers the
  // question without dragging a multi-GB track into memory — the same reason
  // verification samples windows instead of reading the file.
  try {
    const head = await readStoreHead(store, vName, MOOV_PROBE_BYTES);
    if (head && parseTracks(head).audio) {
      const moved = await promote(store, vName, name);
      return {
        ...moved,
        segmentsDone: vres.segmentsDone,
        total: vres.total,
        format: vres.format,
        mergeSkipped: "variant-carries-audio",
      };
    }
  } catch {
    /* An unreadable video head is not our decision to make here; the merge
       below will report whatever is actually wrong with it. */
  }

  const ares = await runHls(
    {
      ...plan,
      ...audio,
      keyBytes: plan.keyBytes,
      audio: undefined,
    },
    store,
    aName,
    optsFor("audio")
  );
  if (!ares.ok) {
    // The soundtrack could not be fetched (expired rendition, a 404 on that
    // group). A completed picture with no sound is still worth keeping, so the
    // video track is promoted and the caller is told exactly what was lost —
    // refusing the whole job here is what turns a download into nothing at all.
    await store.remove(aName).catch(() => {});
    const moved = await promote(store, vName, name);
    return {
      ...moved,
      segmentsDone: vres.segmentsDone,
      total: vres.total,
      format: vres.format,
      mergeFailed: (ares.error && ares.error.message) || "audio track failed",
    };
  }

  const vBytes = await readStore(store, vName);
  const aBytes = await readStore(store, aName);

  let merged;
  try {
    merged = mergeTrackFiles(vBytes, aBytes);
  } catch (e) {
    // A file we cannot merge is still two playable halves; do not throw away a
    // completed download over it.
    await store.remove(aName).catch(() => {});
    const moved = await promote(store, vName, name);
    return {
      ...moved,
      segmentsDone: vres.segmentsDone + ares.segmentsDone,
      total: vres.total + ares.total,
      format: vres.format,
      mergeFailed: (e && e.message) || String(e),
    };
  }

  await store.remove(vName).catch(() => {});
  await store.remove(aName).catch(() => {});
  await commitBytes(store, name, merged);

  return {
    ok: true,
    bytesWritten: merged.byteLength,
    segmentsDone: vres.segmentsDone + ares.segmentsDone,
    total: vres.total + ares.total,
    format: "mp4",
    merged: true,
  };
}

/** Move a finished temporary track to the final name. */
async function promote(store, from, to) {
  const bytes = await readStore(store, from);
  await store.remove(from).catch(() => {});
  await commitBytes(store, to, bytes);
  return { ok: true, bytesWritten: bytes.byteLength, segmentsDone: 0, total: 0, format: "mp4" };
}

/**
 * Write a finished byte image to its final name, discarding anything a killed
 * attempt left there.
 *
 * Both callers build these bytes in one go out of the temporary track files, so
 * whatever already sits at `to` is a partial image from an earlier attempt —
 * appending onto it would leave the finished download holding the stream twice.
 */
async function commitBytes(store, to, bytes) {
  const out = await store.open(to);
  try {
    // A fresh writable would zero-fill, so the cut goes through the handle.
    if (typeof out.truncateTo === "function") await out.truncateTo(0);
    else await out.truncate();
    await out.append(bytes);
  } finally {
    await out.close().catch(() => {});
  }
  return bytes.byteLength;
}

async function readStore(store, name) {
  const h = await store.open(name);
  try {
    return await h.readAll();
  } finally {
    await h.close().catch(() => {});
  }
}

/**
 * Read only the first `max` bytes of a stored file.
 *
 * `ftyp`+`moov` live at the front of a fragmented MP4, so a bounded head window
 * is enough to ask "does this track already carry audio?" without loading a
 * multi-GB download into memory. Falls back to a full read only for a store
 * that exposes no ranged reader (the memory store used in tests).
 */
const MOOV_PROBE_BYTES = 2 * 1024 * 1024;
async function readStoreHead(store, name, max) {
  const h = await store.open(name);
  try {
    if (typeof h.readRange === "function") return await h.readRange(0, Math.min(max, h.size || max));
    return await h.readAll();
  } finally {
    await h.close().catch(() => {});
  }
}

/**
 * Merge a video-only and an audio-only MP4 into one file.
 *
 * Split out from the runner so it can be tested without a network at all.
 * Throws a readable error when either input is not a single-track MP4.
 */
export function mergeTrackFiles(videoBytes, audioBytes) {
  const v = parseTracks(videoBytes);
  const a = parseTracks(audioBytes);
  if (!v.tracks.length) throw new Error("video track: no MP4 track found");
  if (!a.tracks.length) throw new Error("audio track: no MP4 track found");

  const vTrack = v.video || v.tracks.find((t) => t.type === HANDLER.VIDEO) || v.tracks[0];
  const aTrack = a.audio || a.tracks.find((t) => t.type === HANDLER.AUDIO);
  if (!aTrack) throw new Error("audio track: no audio track found");

  const vSamples = extractSamples(videoBytes, vTrack.id);
  const aSamples = extractSamples(audioBytes, aTrack.id);
  if (!vSamples || !vSamples.samples.length) throw new Error("video track: no samples");
  if (!aSamples || !aSamples.samples.length) throw new Error("audio track: no samples");

  return muxTracks([vSamples, aSamples]);
}

// ---------------------------------------------------------------------------
// Direct files
// ---------------------------------------------------------------------------

/**
 * Download a direct media file, using byte ranges when the server offers them.
 *
 * The first response tells us the size and whether ranges are supported. If a
 * window comes up short, only the missing tail is re-requested — never the
 * whole file.
 */
export async function runDirect(url, store, name, opts = {}) {
  const handle = await store.open(name);
  const reqOpts = { ...(opts.requestOpts || {}), signal: opts.signal };
  const onProgress = opts.onProgress || (() => {});

  try {
    // A process killed mid-append leaves a partly written chunk past the last
    // boundary the sidecar recorded. Appending from that offset would splice a
    // fragment into the middle of the file and permanently misalign it — and
    // because `have` would then be the corrupt length, every subsequent Resume
    // would resume from the SAME broken offset, so the job could never recover.
    // HLS/DASH already self-heal this way (see runHls); a direct file must too.
    if (handle.unrecordedBytes > 0 && typeof handle.truncateTo === "function") {
      await handle.truncateTo(handle.recordedSize);
    }
    // A resumed job already has bytes on disk: ask for the rest, not the whole
    // file again. `have` is the recorded boundary, not the (possibly torn) raw
    // file length.
    const have = handle.size || 0;
    const firstOpts = have > 0 ? { ...reqOpts, headers: { ...(reqOpts.headers || {}), Range: `bytes=${have}-` } } : reqOpts;

    const head = await request(url, firstOpts);
    const total = int(head.headers.get("content-length"));
    const acceptRanges = /bytes/i.test(head.headers.get("accept-ranges") || "");
    const contentRange = /^bytes\s*=?\s*(\d+)-(\d+)\/(\d+)/i.exec(head.headers.get("content-range") || "");
    // On a 206 the Content-Length is only THIS slice: the resource's true size
    // is the third field of Content-Range. Preferring Content-Length here would
    // make a ranged resume look like an over-long response.
    const fullSize = contentRange ? int(contentRange[3]) : total;
    const rangeStart = contentRange ? int(contentRange[1]) : 0;

    if (have > 0 && contentRange && rangeStart > have) {
      throw new JobError(ERROR.RANGE_MISMATCH, `server started range at ${rangeStart}, expected ${have}`);
    }
    if (have > 0 && contentRange && rangeStart < have) {
      // Server rewound into bytes we already hold; truncating to the requested
      // start would duplicate/garble the file. Refuse rather than splice.
      throw new JobError(ERROR.RANGE_MISMATCH, `server range started at ${rangeStart}, already have ${have}`);
    }

    // We asked for `bytes=have-` and got a 200 with the whole file: the server
    // ignores Range. Truncate first, or we would append a second copy on top of
    // the bytes already on disk and produce a corrupt file.
    if (have > 0 && !contentRange) {
      if (typeof handle.truncate !== "function") {
        throw new JobError(ERROR.RANGE_MISMATCH, "server ignored the Range request and the store cannot truncate");
      }
      await handle.truncate();
    }

    let received = contentRange ? rangeStart : 0;
    let appended = 0;

    // Fetch streams deliver small (often 64KB) chunks. Writing every chunk
    // separately makes the sink do one open/write/close cycle per 64KB and
    // floods storage with progress messages; batching ~1MB keeps appends
    // cheap while losing at most one batch if the process is killed (the
    // resume offsets still line up because the batch is written atomically).
    const DIRECT_BATCH_BYTES = 1024 * 1024;
    const batch = [];
    let batchLen = 0;
    const flushBatch = async () => {
      if (!batch.length) return;
      const out = batch.length === 1 ? batch[0] : concatBytes(batch, batchLen);
      batch.length = 0;
      batchLen = 0;
      await handle.append(out);
      appended += out.length;
      received = (contentRange ? rangeStart : 0) + appended;
      onProgress(received, fullSize || 0);
    };
    const pushChunk = async (chunk) => {
      if (!chunk || !chunk.length) return;
      batch.push(chunk);
      batchLen += chunk.length;
      if (batchLen >= DIRECT_BATCH_BYTES) await flushBatch();
    };

    const drain = async (res) => {
      // `timedChunks` gives each read its own idle ceiling: a big file that keeps
      // streaming is fine, a body that goes silent aborts instead of hanging.
      for await (const chunk of timedChunks(res, reqOpts.timeoutMs, reqOpts.signal)) {
        await pushChunk(chunk);
      }
      await flushBatch();
    };

    await drain(head);

    // Short window? Fetch only the missing tail.
    if (fullSize && received < fullSize && acceptRanges) {
      received = await fillTail(url, handle, received, fullSize, reqOpts, onProgress);
    }

    if (fullSize && received !== fullSize) {
      throw new JobError(ERROR.RANGE_MISMATCH, `expected ${fullSize} bytes, received ${received}`);
    }

    return { ok: true, bytesWritten: handle.size, total: fullSize || handle.size, format: guessDirectFormat(url, head.headers.get("content-type") || "") };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function fillTail(url, handle, start, total, reqOpts, onProgress) {
  let received = start;
  while (received < total) {
    const res = await request(url, { ...reqOpts, headers: { ...(reqOpts.headers || {}), Range: `bytes=${received}-` } });
    const cr = /^bytes\s*=?\s*(\d+)-(\d+)\/(\d+)/i.exec(res.headers.get("content-range") || "");
    if (cr) {
      const crStart = int(cr[1]);
      const crTotal = int(cr[3]);
      if (crStart !== received) {
        throw new JobError(ERROR.RANGE_MISMATCH, `tail range started at ${crStart}, expected ${received}`);
      }
      if (total && crTotal !== total) {
        throw new JobError(ERROR.RANGE_MISMATCH, `resource size changed from ${total} to ${crTotal}`);
      }
    } else if (received > 0) {
      // A tail request must return 206/content-range; a 200 here is a full
      // body starting at byte 0 and appending it would corrupt the file.
      throw new JobError(ERROR.RANGE_MISMATCH, "server ignored Range while filling short tail");
    }
    let added = 0;
    const tailBatch = [];
    let tailLen = 0;
    const flushTail = async () => {
      if (!tailBatch.length) return;
      const out = tailBatch.length === 1 ? tailBatch[0] : concatBytes(tailBatch, tailLen);
      tailBatch.length = 0;
      tailLen = 0;
      await handle.append(out);
      added += out.length;
      received += out.length;
      onProgress(received, total);
    };
    for await (const chunk of timedChunks(res, reqOpts.timeoutMs, reqOpts.signal)) {
      if (!chunk || !chunk.length) continue;
      tailBatch.push(chunk);
      tailLen += chunk.length;
      if (tailLen >= 1024 * 1024) await flushTail();
    }
    await flushTail();
    if (added === 0) {
      throw new JobError(ERROR.RANGE_MISMATCH, `range request at ${received} returned no data`);
    }
  }
  return received;
}

/**
 * The extension a direct file must be saved under, taken from its URL.
 *
 * Reporting every file as "mp4" was wrong in a way the user sees: a `.mkv` or
 * `.mp3` download landed on disk with the wrong extension and the wrong MIME
 * type. When the URL says nothing, MP4 is the best guess — it is the container
 * the web serves most often, and a wrong extension is still fixable by the user.
 *
 * `contentType` participates too: many HLS CDNs serve an MPEG-TS stream from a
 * path ending in `.mp4`. The bytes are a transport stream, so the output is
 * named `.ts` (and remuxed to a real MP4 afterwards).
 */
const DIRECT_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|ts|flv|ogv|3gp|m4a|mp3|aac|ogg|oga|opus|wav|flac)(?:[?#]|$)/i;

export function guessDirectFormat(url, contentType = "") {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (/^(video\/mp2t|video\/mpeg-ts|application\/mp2t)$/.test(ct)) return "ts";
  const m = DIRECT_EXT_RE.exec(String(url));
  return m ? m[1].toLowerCase() : "mp4";
}

/** Join byte chunks into one buffer. */
function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function int(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : 0;
}

/** Verify the finished output before it is handed to the download stage. */
export async function verifyFromStore(store, name, format) {
  const handle = await store.open(name);
  try {
    const bytes = await handle.readAll();
    return verifyOutput(format, bytes);
  } finally {
    await handle.close().catch(() => {});
  }
}
