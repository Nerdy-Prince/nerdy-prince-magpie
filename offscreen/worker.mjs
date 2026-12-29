// ---------------------------------------------------------------------------
// Offscreen document: the only place that downloads.
//
// Why here: popup and side-panel pages are destroyed the moment they close, so
// they must own no jobs and no network work. The service worker is also
// evicted after ~30s idle. An offscreen document with reason BLOBS lives as
// long as the work does.
//
// Responsibilities:
//   * run the engine against a job
//   * stream bytes into OPFS
//   * verify the output structurally
//   * hand a blob URL to the service worker for chrome.downloads
//
// It holds no authoritative state: progress is pushed to the service worker,
// which persists it. If this document is torn down, the SW marks the job
// interrupted and a Resume rebuilds the world from storage + the OPFS file.
// ---------------------------------------------------------------------------

import { createOpfsStore } from "./opfs-store.mjs";
import { resolveHls, runHls, runMerged, runLive, runDirect, request, outputExt, mimeForExt } from "../core/engine.mjs";
import { parseMpd, buildDashPlan } from "../core/dash.mjs";
import { verifyOutput, verifyOutputStream } from "../core/verify.mjs";
import { ERROR, JobError, STATE } from "../core/job.mjs";
import { parsePlaylist } from "../core/hls.mjs";
import { hlsDrmReasons, pickBestVariant, sortByQuality } from "../core/classify.mjs";
import { makeFilename } from "../core/name.mjs";
import { convertTsToMp4, isMpegTs } from "../core/ts.mjs";
import { remuxMp4ToPlain, isFragmentedMp4, parseTracks } from "../core/mp4.mjs";
import { sniffContainer } from "../core/sniff.mjs";
import { runYoutubeTracks } from "../core/youtube-job.mjs";


const store = createOpfsStore("magpie");

// Active jobs in this document. A job missing from here after a wake-up is
// exactly what the SW treats as interrupted.
const active = new Map(); // jobId -> { controller, promise }

/** Send progress to the service worker, which persists it. */
function emit(type, payload) {
  try {
    // No receiver (the SW is asleep) rejects the promise; that is normal and
    // the SW reconciles from storage when it wakes.
    const p = chrome.runtime.sendMessage({ type, ...payload });
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {
    /* context torn down */
  }
}

function progress(jobId, patch) {
  emit("JOB_PROGRESS", { jobId, ...patch });
}

// ---------------------------------------------------------------------------
// Job entry point
// ---------------------------------------------------------------------------

/**
 * Start (or resume) a job.
 * @param {object} job a persisted job record from the service worker
 */
async function startJob(job) {
  if (active.has(job.id)) return { ok: false, reason: "already running" };

  const controller = new AbortController();
  const entry = { controller, promise: null };
  active.set(job.id, entry);

  entry.promise = (async () => {
    try {
      await runJob(job, controller.signal);
    } catch (err) {
      const code = (err && err.code) || ERROR.NETWORK;
      // Cancellation is not a failure, and the SW owns whatever state follows
      // a stop: `paused` for a VOD cancel, `interrupted` when a live stop could
      // not finish in time, `done` once a stopped recording is finalized. All
      // this path may add is a note, or it would overwrite that state.
      if (code === ERROR.CANCELLED) {
        progress(job.id, { note: "cancelled" });
      } else {
        progress(job.id, {
          state: code === ERROR.DRM || code === ERROR.LIVE ? STATE.UNSUPPORTED : STATE.FAILED,
          error: { code, message: (err && err.message) || String(err) },
        });
      }
    } finally {
      active.delete(job.id);
      // Tells the SW to drop the declarativeNetRequest rule it added for this
      // job. Emitted for every ending, success or not.
      emit("JOB_ENDED", { jobId: job.id });
    }
  })();

  return { ok: true };
}

/**
 * List the variants of an HLS master playlist so the panel can offer a
 * selector. Read-only: it never downloads a segment.
 */
async function listVariants(url) {
  const res = await request(url, { maxRetries: 1 });
  const text = await res.text();
  const parsed = parsePlaylist(text, url);

  if (parsed.type === "master") {
    const best = pickBestVariant(parsed.variants);

    // EXT-X-KEY lives in the media playlists, not the master, so a master that
    // lists no DRM says nothing about whether the stream is encrypted. Read the
    // variant a download would default to — the same one the panel pre-selects —
    // rather than every variant: that keeps it to one extra request per row, and
    // the downloader re-checks whichever variant the user actually picks.
    let drm = hlsDrmReasons(parsed);
    let isLive = false;
    let note = "";
    if (best) {
      try {
        const media = parsePlaylist(await (await request(best.uri, { maxRetries: 1 })).text(), best.uri);
        if (media.type !== "master") {
          drm = drm.concat(hlsDrmReasons(media));
          isLive = !!media.isLive;
        }
      } catch (e) {
        // The variant could not be read at all — not evidence either way, so say
        // so instead of reporting the row as clean. The download path will
        // surface the real failure.
        note = `could not read ${best.uri}: ${(e && e.message) || e}`;
      }
    }

    return {
      ok: true,
      type: "master",
      // Highest quality first: the panel renders this list straight into the
      // dropdown, so the order here is what the user sees and what "the first
      // option is the best one" has to mean. Playlist order is arbitrary.
      variants: sortByQuality(parsed.variants).map((v) => ({
        uri: v.uri,
        bandwidth: v.bandwidth,
        width: v.width,
        height: v.height,
        codecs: v.codecs || "",
        name: v.name || "",
      })),
      // The alternate renditions this master groups (a demuxed audio track, an
      // alternate angle). They are CHILDREN of this master — the player fetches
      // them while it plays — so they must never become rows of their own; the
      // panel hides any row whose URL is one of these, which is what stops one
      // video from appearing as "the video" and "the audio" separately.
      renditions: (parsed.renditions || [])
        .filter((r) => r && r.uri)
        .map((r) => ({ type: r.type || r.kind || "", uri: r.uri, name: r.name || "" })),
      best,
      drm: drm.length ? [...new Set(drm)].join("; ") : null,
      isLive,
      note,
    };
  }

  const drm = hlsDrmReasons(parsed);
  return {
    ok: true,
    type: "media",
    variants: [],
    best: null,
    isLive: !!parsed.isLive,
    segments: parsed.segments.length,
    duration: parsed.duration,
    drm: drm.length ? drm.join("; ") : null,
  };
}

async function runJob(job, signal) {
  const { id, kind } = job;
  const outName = `${id}.bin`;

  progress(id, { state: STATE.RESOLVING });

  // The service worker writes a refreshed URL back to `job.url`; there is no
  // separate `refreshedUrl` field, and reading one here was dead code.
  const url = job.url;

  if (kind === "hls") return runHlsJob(job, url, outName, signal);
  if (kind === "dash") return runDashJob(job, url, outName, signal);
  if (kind === "live") return runLiveJob(job, url, outName, signal);
  if (kind === "youtube") return runYoutubeJob(job, outName, signal);
  return runDirectJob(job, url, outName, signal);
}

// ---------------------------------------------------------------------------
// HLS
// ---------------------------------------------------------------------------

async function runHlsJob(job, url, outName, signal) {
  const plan = await resolveHls(url, {
    signal,
    variant: job.variant || null,
    onRetry: (attempt, delay, code) =>
      progress(job.id, { note: `retry ${attempt} in ${delay}ms (${code})` }),
  });

  progress(job.id, {
    state: STATE.DOWNLOADING,
    planFormat: plan.format,
    segmentsTotal: plan.segments.length + (plan.audio ? plan.audio.segments.length : 0),
    variant: plan.variant,
    duration: plan.duration,
    kind: plan.kind,
    variants: plan.master && plan.master.variants ? plan.master.variants : [],
    splitAudio: !!plan.audio,
  });

  // Segments already on disk from a previous run are never fetched again.
  const done = new Set(Object.keys(job.segments || {}).map(Number));
  const audioDone = new Set(Object.keys(job.audioSegments || {}).map(Number));
  let completed = done.size + audioDone.size;
  const total = plan.segments.length + (plan.audio ? plan.audio.segments.length : 0);

  const isComplete = (track, i) => (track === "audio" ? audioDone.has(i) : done.has(i));

  // Per-track counters: `runHls` reports the total for its own track, resumed
  // segments included, so the two are summed rather than added to the resume
  // sets again (which would double-count them).
  const perTrack = { video: done.size, audio: audioDone.size };

  const result = await runMerged(plan, store, outName, {
    signal,
    concurrency: job.concurrency || 4,
    isComplete,
    onSegment: (track, i) => {
      completed++;
      // Persist the segment index, not just a counter: this is the resume key.
      // Split-audio jobs carry two independent indices, so the track goes with it.
      emit("JOB_SEGMENT_DONE", {
        jobId: job.id,
        index: i,
        track: track || "video",
        segmentsDone: completed,
        segmentsTotal: total,
      });
    },
    onProgress: (track, d, t, bytes) => {
      perTrack[track || "video"] = d;
      progress(job.id, { segmentsDone: perTrack.video + perTrack.audio, segmentsTotal: total, bytes });
    },
    requestOpts: {
      signal,
      onRetry: (attempt, delay, code) => progress(job.id, { note: `retry ${attempt} in ${delay}ms (${code})` }),
    },
  });

  if (!result.ok) throw result.error;

  if (result.mergeFailed) {
    progress(job.id, {
      note: `audio track could not be joined (${result.mergeFailed}); saved the video track only`,
      mergeFailed: result.mergeFailed,
    });
  } else if (result.mergeSkipped && result.mergeSkipped !== "variant-carries-audio") {
    // `variant-carries-audio` is not a loss — the variant's own playlist already
    // held the soundtrack (verified from the downloaded bytes), so the file has
    // sound and there is nothing to warn about.
    progress(job.id, {
      note:
        result.mergeSkipped === "dash-audio-init-missing"
          ? "audio track has no initialization segment; saved the video track only"
          : "audio is a separate MPEG-TS track that cannot be joined without re-encoding; saved the video track only",
      mergeSkipped: result.mergeSkipped,
    });
  }

  progress(job.id, { state: STATE.VERIFYING, bytes: result.bytesWritten });
  const finalized = await verifyAndConvert(outName, plan.format, plan.kind, result.bytesWritten, {
    jobId: job.id,
    isHls: true,
  });
  await finalize(job, outName, finalized.ext, finalized.bytes, signal);
}

// ---------------------------------------------------------------------------
// DASH
// ---------------------------------------------------------------------------

async function runDashJob(job, url, outName, signal) {
  const res = await request(url, { signal });
  const mpdText = await res.text();

  if (/<ContentProtection\b/i.test(mpdText)) {
    throw new JobError(ERROR.DRM, "unsupported: DRM (DASH ContentProtection declared)");
  }

  let mpd;
  try {
    mpd = parseMpd(mpdText, url);
  } catch (e) {
    throw new JobError(ERROR.UNSUPPORTED_FORMAT, `unsupported: ${(e && e.message) || e}`);
  }
  if (!mpd.isStatic) throw new JobError(ERROR.LIVE, "unsupported: live (MPD type is not static)");

  const plan = buildDashPlan(mpd);
  if (!plan) throw new JobError(ERROR.UNSUPPORTED_FORMAT, "unsupported: manifest has no usable video representation");

  const total = plan.segments.length + (plan.audio ? plan.audio.segments.length : 0);
  progress(job.id, {
    state: STATE.DOWNLOADING,
    planFormat: "mp4",
    segmentsTotal: total,
    duration: mpd.duration,
    kind: "video",
    variant: plan.variant,
    splitAudio: !!plan.audio,
  });

  const done = new Set(Object.keys(job.segments || {}).map(Number));
  const audioDone = new Set(Object.keys(job.audioSegments || {}).map(Number));
  let completed = done.size + audioDone.size;
  const perTrack = { video: done.size, audio: audioDone.size };

  const result = await runMerged(plan, store, outName, {
    signal,
    concurrency: job.concurrency || 4,
    isComplete: (track, i) => (track === "audio" ? audioDone.has(i) : done.has(i)),
    onSegment: (track, i) => {
      completed++;
      emit("JOB_SEGMENT_DONE", {
        jobId: job.id,
        index: i,
        track: track || "video",
        segmentsDone: completed,
        segmentsTotal: total,
      });
    },
    onProgress: (track, d, t, bytes) => {
      perTrack[track || "video"] = d;
      progress(job.id, { segmentsDone: perTrack.video + perTrack.audio, segmentsTotal: total, bytes });
    },
    requestOpts: { signal },
  });

  if (!result.ok) throw result.error;

  if (result.mergeSkipped) {
    progress(job.id, {
      note: "audio track has no initialization segment; saved the video track only",
      mergeSkipped: result.mergeSkipped,
    });
  }

  progress(job.id, { state: STATE.VERIFYING, bytes: result.bytesWritten });
  const finalized = await verifyAndConvert(outName, "mp4", "video", result.bytesWritten, { jobId: job.id });
  await finalize(job, outName, finalized.ext, finalized.bytes, signal);
}

// ---------------------------------------------------------------------------
// Live HLS recording
// ---------------------------------------------------------------------------

/**
 * Record a live HLS stream until the stream ends, the user stops it, or a cap
 * is reached. Unlike a VOD job this has no "expected" length: progress is
 * segments written and seconds captured, and every ordinary ending is a
 * success, because the bytes on disk are a complete, playable prefix.
 */
async function runLiveJob(job, url, outName, signal) {
  const plan = await resolveHls(url, {
    waitForLive: true,
    signal,
    variant: job.variant || null,
    onRetry: (attempt, delay, code) => progress(job.id, { note: `retry ${attempt} in ${delay}ms (${code})` }),
  });

  if (!plan.live) {
    // The stream ended between the panel's check and this job: fall through to
    // the ordinary path rather than recording nothing.
    return runHlsJob(job, url, outName, signal);
  }

  // A recording cannot be resumed mid-file: the playlist window has moved on,
  // and appending to a partial file would interleave segments out of order.
  // Starting clean is the only ending that is never corrupt.
  await store.remove(outName).catch(() => {});

  progress(job.id, {
    state: STATE.DOWNLOADING,
    planFormat: plan.format,
    live: true,
    kind: plan.kind,
    variant: plan.variant,
    segmentsTotal: 0,
    segmentsDone: 0,
    bytes: 0,
    duration: 0,
  });

  const result = await runLive(plan, store, outName, {
    signal,
    maxDurationSec: job.liveMaxSec > 0 ? job.liveMaxSec : 0,
    maxBytes: job.liveMaxBytes > 0 ? job.liveMaxBytes : 0,
    pollIntervalMs: job.pollIntervalMs || 0,
    onSegment: (i) => {
      emit("JOB_PROGRESS", { jobId: job.id, segmentsDone: i + 1, segmentsTotal: 0, live: true });
    },
    onProgress: (written, _t, bytes, recorded) => {
      progress(job.id, { segmentsDone: written, bytes, recordedSec: Math.round(recorded) });
    },
    requestOpts: {
      signal,
      onRetry: (attempt, delay, code) => progress(job.id, { note: `retry ${attempt} in ${delay}ms (${code})` }),
    },
  });

  if (!result.ok) throw result.error;

  const secs = Math.round(result.recordedSec || 0);
  const why = {
    endlist: "the stream ended",
    aborted: "you stopped the recording",
    maxDuration: "the recording limit was reached",
    maxBytes: "the size limit was reached",
    maxMs: "the time limit was reached",
    unknown: "recording stopped",
  }[result.stopReason || "unknown"];

  progress(job.id, {
    state: STATE.VERIFYING,
    bytes: result.bytesWritten,
    recordedSec: secs,
    stopReason: result.stopReason || null,
    sequenceGaps: result.sequenceGaps,
    note: `recorded ${secs}s (${result.segmentsDone} segments) — ${why}`,
  });

  const finalized = await verifyAndConvert(outName, plan.format, plan.kind, result.bytesWritten, {
    jobId: job.id,
    isRecording: true,
  });
  await finalize(job, outName, finalized.ext, finalized.bytes, signal);
}

// ---------------------------------------------------------------------------
// YouTube: video and AAC are separate adaptive tracks; merge without re-encoding.
// ---------------------------------------------------------------------------
async function runYoutubeJob(job, outName, signal) {
  const yt = job.youtube || {};
  if (!yt.videoUrl || !yt.audioUrl) throw new JobError(ERROR.NETWORK, "نشانی‌های تازهٔ یوتیوب در دسترس نیست؛ دوباره تلاش کن.");
  progress(job.id, {
    state: STATE.DOWNLOADING,
    variant: { uri: yt.itag ? `yt:${yt.height || 0}:${yt.itag}` : "", height: yt.height || 0, width: job.variant?.width || 0 },
    duration: job.duration || 0,
  });
  const merged = await runYoutubeTracks(yt.videoUrl, yt.audioUrl, { video: yt.videoSize, audio: yt.audioSize }, {
    signal,
    onProgress: (received, total) => progress(job.id, { bytes: received, bytesTotal: total }),
  });
  progress(job.id, { state: STATE.VERIFYING, bytes: merged.byteLength });
  // Require both tracks and a clean container before calling the file complete.
  const tracks = parseTracks(merged);
  if (!tracks.video || !tracks.audio) {
    throw new JobError(ERROR.VERIFY_FAILED, "خروجی یوتیوب هر دو مسیر تصویر و صدا را ندارد.");
  }
  if (!tracks.video.height || !tracks.video.width) {
    throw new JobError(ERROR.VERIFY_FAILED, "ابعاد تصویر خروجی یوتیوب معتبر نیست.");
  }
  if (yt.height && Math.round(tracks.video.height) !== Number(yt.height)) {
    throw new JobError(ERROR.VERIFY_FAILED, `کیفیت خروجی (${tracks.video.height}p) با انتخاب (${yt.height}p) برابر نیست.`);
  }
  const h = await store.open(outName);
  try {
    if (typeof h.truncateTo === "function") await h.truncateTo(0);
    else await h.truncate();
    await h.append(merged);
  } finally { await h.close().catch(() => {}); }
  const verified = await verifyStoreFile("mp4", outName, merged.byteLength);
  if (!verified.ok) throw new JobError(ERROR.VERIFY_FAILED, `سلامت خروجی یوتیوب تأیید نشد: ${verified.reasons.join("; ")}`);
  await finalize(job, outName, "mp4", merged.byteLength, signal);
}

// ---------------------------------------------------------------------------
// Direct files
// ---------------------------------------------------------------------------

async function runDirectJob(job, url, outName, signal) {
  progress(job.id, { state: STATE.DOWNLOADING });
  const result = await runDirect(url, store, outName, {
    signal,
    onProgress: (received, total) => progress(job.id, { bytes: received, bytesTotal: total }),
    requestOpts: {
      signal,
      onRetry: (attempt, delay, code) => progress(job.id, { note: `retry ${attempt} in ${delay}ms (${code})` }),
    },
  });

  if (!result.ok) throw result.error;

  // Sniff what actually arrived, not only what the URL/header claimed: a
  // server can label a transport stream `.mp4`, or serve one fragmented-MP4
  // segment under a `.mp4` URL. Conversion (TS/fMP4 -> plain MP4) runs BEFORE
  // structural verification so the verifier judges the final playable file.
  const fmt = result.format;
  const kind = job.kind === "audio" ? "audio" : "video";
  if ({ mp4: 1, m4v: 1, mov: 1, ts: 1 }[fmt]) {
    progress(job.id, { state: STATE.VERIFYING, bytes: result.bytesWritten });
  }
  const finalized = await verifyAndConvert(outName, fmt, kind, result.bytesWritten, { jobId: job.id });
  await finalize(job, outName, finalized.ext, finalized.bytes, signal);
}

/**
 * Verify a finished output and normalise its container, in the right order.
 *
 * The previous order — verify first, convert second — is what produced
 * `VERIFY_FAILED: no moov box` for real downloads:
 *   * a `.mp4` URL that actually serves MPEG-TS, or
 *   * an HLS/DASH fMP4 download where `EXT-X-MAP` was absent or the first
 *     segment arrived without its init (the file starts with `styp`/`moof`),
 *   * or a one-click that resolved to a single media fragment.
 * The verifier looked at raw bytes before the remuxer had a chance to make a
 * playable MP4, and even a bare fragment reported the confusing "no moov box".
 *
 * Here the bytes are sniffed first:
 *   - MPEG-TS  -> verified as TS, then remuxed to plain MP4 (if possible);
 *   - fMP4     -> verified as MP4, then rewritten to plain MP4;
 *   - plain MP4 -> verified in place, left untouched;
 *   - bare fMP4 fragment (no moov) -> a clear "only a segment" error, unless
 *     this was an HLS job whose init segment simply could not be read (then
 *     the error explains that the stream is missing its init segment);
 *   - WebM/MKV/FLV/OGG -> passed through, unverified (no structural check).
 */
/**
 * Inspect the opening bytes of a finished MP4 for its tracks. Returns
 * `{ video, audio }` when a moov was readable, or null when we cannot tell
 * (e.g. moov at end of a large direct file) — never guess from an unreadable
 * head and never downgrade a real video to audio.
 */
async function storedTrackSummary(outName, size) {
  try {
    const head = await readStoreRange(outName, 0, Math.min(Number(size) || 0, 2 * 1024 * 1024));
    const info = parseTracks(head);
    if (!info.tracks.length) return null;
    return { video: !!info.video, audio: !!info.audio, tracks: info.tracks.length };
  } catch {
    return null;
  }
}

async function guardAgainstAudioOnly(outName, ext, size, kind) {
  if (ext !== "mp4" || kind === "audio") return { ext, bytes: size };
  const summary = await storedTrackSummary(outName, size);
  if (summary && !summary.video && summary.audio) {
    // A picture-less container must never be delivered as a `.mp4` "video":
    // that is the "picture does not come, only sound" symptom. Label it as
    // audio honestly so the user sees what they actually got.
    console.warn("[magpie] output contains only an audio track; saving as .m4a");
    return { ext: "m4a", bytes: size };
  }
  return { ext, bytes: size };
}

async function verifyAndConvert(outName, declaredFormat, kind, totalSize, meta = {}) {
  const fmt = String(declaredFormat || "").toLowerCase();
  const size = Number(totalSize) || 0;
  if (!size) throw new JobError(ERROR.VERIFY_FAILED, "output failed verification: empty stream", { reasons: ["empty stream"] });

  const head = await readStoreRange(outName, 0, Math.min(size, 1 * 1024 * 1024));
  const sniff = sniffContainer(head);

  // --- MPEG-TS ------------------------------------------------------------
  if (sniff.kind === "ts") {
    const v = await verifyStoreFile("ts", outName, size);
    if (!v.ok) {
      throw new JobError(ERROR.VERIFY_FAILED, `output failed verification: ${v.reasons.join("; ")}`, {
        reasons: v.reasons,
      });
    }
    const converted = await convertStoredToMp4(outName, "ts", kind, size);
    return await guardAgainstAudioOnly(outName, converted.ext, converted.bytes, kind);
  }

  // --- Fragmented MP4 with its init (moov + moof) -------------------------
  if (sniff.kind === "fmp4") {
    const v = await verifyStoreFile("mp4", outName, size);
    if (!v.ok) {
      throw new JobError(ERROR.VERIFY_FAILED, `output failed verification: ${v.reasons.join("; ")}`, {
        reasons: v.reasons,
      });
    }
    const original = await readOutBytes(outName).catch(() => null);
    const converted = await remuxStoredToPlain(outName, size);
    if (converted) {
      // A remux that somehow lost its moov must never be handed to the user;
      // keep the original fMP4 (still playable) instead of failing the job.
      const check = await verifyStoreFile("mp4", outName, converted);
      if (!check.ok) {
        console.warn("[magpie] remuxed file failed verification; keeping the fragmented source", check.reasons);
        if (original) await restoreBytes(outName, original, size).catch(() => {});
      } else {
        return await guardAgainstAudioOnly(outName, "mp4", converted, kind);
      }
    }
    return await guardAgainstAudioOnly(outName, "mp4", size, kind);
  }

  // --- Plain MP4 (moov present in the sniff window) ------------------------
  if (sniff.kind === "mp4") {
    const v = await verifyStoreFile("mp4", outName, size);
    if (!v.ok) {
      throw new JobError(ERROR.VERIFY_FAILED, `output failed verification: ${v.reasons.join("; ")}`, {
        reasons: v.reasons,
      });
    }
    // A fragmented MP4 where moof sat beyond the sniff window: check the file
    // for moof cheaply via verifyStoreFile's box walk result and convert.
    if (v.boxes && v.boxes.includes("moof")) {
      const original = await readOutBytes(outName).catch(() => null);
      const converted = await remuxStoredToPlain(outName, size);
      if (converted) {
        const check = await verifyStoreFile("mp4", outName, converted);
        if (check.ok) return await guardAgainstAudioOnly(outName, "mp4", converted, kind);
        console.warn("[magpie] remuxed MP4 failed verification; restoring the fragmented source", check.reasons);
        if (original) await restoreBytes(outName, original, size).catch(() => {});
      }
    }
    return await guardAgainstAudioOnly(outName, kind === "audio" ? "m4a" : "mp4", size, kind);
  }

  // --- Bare fragmented-MP4 segment (styp/moof/mdat, NO moov) --------------
  if (sniff.kind === "mp4-fragment") {
    throw new JobError(
      ERROR.UNSUPPORTED_FORMAT,
      meta.isHls
        ? "این جریان قطعه‌قطعه (fMP4) است و بخش آغازین (init) آن دریافت نشد؛ از پنل، خودِ پلی‌لیست را دانلود کن"
        : "این فایل فقط یک قطعهٔ ویدیو است (fMP4 بدون بخش آغازین)؛ باید خودِ پلی‌لیست یا فایل کامل را دانلود کنی"
    );
  }

  if (sniff.kind === "html") {
    throw new JobError(ERROR.UNSUPPORTED_FORMAT, "سرور به‌جای ویدیو یک صفحهٔ HTML برگرداند");
  }

  // --- Containers we pass through untouched (no re-encode, ever) -----------
  if (["webm", "mkv", "flv", "ogg"].includes(sniff.kind)) {
    return { ext: sniff.kind, bytes: size };
  }

  // --- Unknown magic: fall back to the declared format and the old paths ---
  if (fmt === "mp4" || fmt === "m4v" || fmt === "mov") {
    const v = await verifyStoreFile("mp4", outName, size);
    if (!v.ok) {
      throw new JobError(ERROR.VERIFY_FAILED, `output failed verification: ${v.reasons.join("; ")}`, {
        reasons: v.reasons,
      });
    }
    return await guardAgainstAudioOnly(outName, kind === "audio" ? "m4a" : "mp4", size, kind);
  }
  if (fmt === "ts") {
    const v = await verifyStoreFile("ts", outName, size);
    if (!v.ok) {
      throw new JobError(ERROR.VERIFY_FAILED, `output failed verification: ${v.reasons.join("; ")}`, {
        reasons: v.reasons,
      });
    }
    return { ext: "ts", bytes: size };
  }
  return { ext: outputExt(fmt, kind), bytes: size };
}

async function readStoreRange(name, start, end) {
  const h = await store.open(name);
  try {
    if (typeof h.readRange === "function") return await h.readRange(start, end);
    const all = await h.readAll();
    return all.slice(start, end);
  } finally {
    await h.close().catch(() => {});
  }
}

async function readOutBytes(name) {
  const h = await store.open(name);
  try {
    return await h.readAll();
  } finally {
    await h.close().catch(() => {});
  }
}

/** Rewrite a fragmented MP4 in place to a plain MP4; returns new byte length or 0. */
async function remuxStoredToPlain(outName, totalSize) {
  let raw;
  try {
    raw = await readOutBytes(outName);
  } catch {
    return 0;
  }
  if (!raw || !raw.length) return 0;
  let plain = null;
  try {
    plain = remuxMp4ToPlain(raw);
  } catch (e) {
    console.warn("[magpie] fragmented MP4 could not be rewritten:", (e && e.message) || e);
    return 0;
  }
  if (!plain || !plain.length) return 0;
  try {
    await restoreBytes(outName, plain, totalSize);
    return plain.byteLength;
  } catch (e) {
    console.warn("[magpie] rewritten MP4 could not be stored:", (e && e.message) || e);
    return 0;
  }
}

async function restoreBytes(outName, bytes, fallbackSize) {
  const h = await store.open(outName);
  try {
    if (typeof h.truncateTo === "function") await h.truncateTo(0);
    else await h.truncate();
    await h.append(bytes);
    return bytes.byteLength;
  } finally {
    await h.close().catch(() => {});
  }
}

/**
 * Convert a stored output to a plain MP4 when its container is not already
 * one that every player accepts:
 *
 *   * MPEG-TS (`ts`) -> plain MP4 via the pure-JS remuxer (H.264/AAC).
 *   * Fragmented MP4 (`moof` present, e.g. HLS fMP4 / DASH / MediaRecorder's
 *     MP4) -> plain MP4 with complete sample tables.
 *
 * A stream whose codecs cannot be carried (e.g. HEVC in TS) is left untouched
 * under its original extension rather than failing the job. The remuxed bytes
 * replace the stored file so previews and re-downloads use the playable copy.
 */
async function convertStoredToMp4(outName, format, kind, totalSize) {
  const fmt = String(format || "").toLowerCase();
  const originalExt = fmt === "ts" ? "ts" : kind === "audio" ? "m4a" : fmt === "webm" ? "webm" : fmt === "mkv" ? "mkv" : "mp4";
  // Only containers we can rewrite need reading at all.
  if (!["ts", "mpegts", "m2ts", "mp4", "m4v", "mov"].includes(fmt)) {
    return { ext: originalExt, bytes: totalSize };
  }

  // Peek at the opening bytes first so a plain MP4 — the overwhelmingly common
  // direct download — does not have to load the entire multi-GB file into RAM
  // just to be told it needs no conversion.
  let raw;
  try {
    const h = await store.open(outName);
    try {
      const total = Math.min(Number(totalSize) || h.size || 0, 1 * 1024 * 1024);
      if (typeof h.readRange === "function" && total > 0) {
        const head = await h.readRange(0, total);
        const looksTs = isMpegTs(head);
        const looksMp4 = !looksTs && head.length >= 12 && String.fromCharCode(head[4], head[5], head[6], head[7]) === "ftyp";
        if (looksMp4 && !isFragmentedMp4(head)) {
          // A plain, non-fragmented MP4 is already playable everywhere.
          return { ext: originalExt, bytes: totalSize };
        }
        if (!looksTs && !looksMp4) {
          return { ext: originalExt, bytes: totalSize };
        }
      }
      raw = await h.readAll();
    } finally {
      await h.close().catch(() => {});
    }
  } catch {
    return { ext: originalExt, bytes: totalSize };
  }
  if (!raw || !raw.length) return { ext: originalExt, bytes: totalSize };

  // Sniff by content first: a server can mislabel a TS as .mp4 or vice versa.
  const looksTs = isMpegTs(raw);
  const looksMp4 = !looksTs && raw.length >= 12 && String.fromCharCode(raw[4], raw[5], raw[6], raw[7]) === "ftyp";

  let converted = null;
  try {
    if (looksTs) {
      converted = convertTsToMp4(raw).bytes;
    } else if (looksMp4 && isFragmentedMp4(raw)) {
      converted = remuxMp4ToPlain(raw);
    }
  } catch (e) {
    console.warn("[magpie] container conversion skipped:", (e && e.message) || e);
    converted = null;
  }

  if (!converted || !converted.length) {
    return { ext: originalExt, bytes: totalSize };
  }
  try {
    const h = await store.open(outName);
    try {
      if (typeof h.truncateTo === "function") await h.truncateTo(0);
      else await h.truncate();
      await h.append(converted);
    } finally {
      await h.close().catch(() => {});
    }
    return { ext: "mp4", bytes: converted.byteLength };
  } catch (e) {
    console.warn("[magpie] container conversion could not be stored:", (e && e.message) || e);
    return { ext: originalExt, bytes: totalSize };
  }
}

async function readOut(name) {
  const h = await store.open(name);
  try {
    return await h.readAll();
  } finally {
    await h.close().catch(() => {});
  }
}

/**
 * Verify a finished file by SAMPLING the store, never reading it all into
 * memory. A multi-GB download read as one Uint8Array OOM-killed the offscreen
 * renderer at the VERIFYING step (after the bytes were already safe on disk).
 * `verifyOutputStream` reads only small head/tail/box-header windows.
 */
async function verifyStoreFile(kind, name, totalSize) {
  const h = await store.open(name);
  try {
    const size = Number(totalSize) || h.size || 0;
    // Reuse ONE File snapshot for every range read: each getFile() call costs
    // an OPFS handle open, and a fragmented MP4 has thousands of boxes to walk,
    // so per-box opens made verification visibly slow on long streams.
    let file = null;
    try {
      file = await h.getFile();
    } catch {
      /* fall back to per-call reads */
    }
    const readRange =
      file && typeof file.slice === "function"
        ? async (start, end) => {
            const slice = file.slice(start, end == null ? size : end);
            return new Uint8Array(await slice.arrayBuffer());
          }
        : (start, end) => h.readRange(start, end);
    return await verifyOutputStream(kind, size, readRange);
  } finally {
    await h.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Finalize: hand a blob URL to the service worker
// ---------------------------------------------------------------------------

/**
 * The blob URL is created HERE, from the OPFS File object, so the bytes are
 * never loaded into memory by the extension. The SW passes the URL straight to
 * chrome.downloads and revokes it on complete/interrupted.
 */
async function finalize(job, outName, ext, bytesWritten, signal) {
  progress(job.id, { state: STATE.FINALIZING });

  const h = await store.open(outName);
  let file;
  try {
    file = await h.getFile();
  } finally {
    await h.close().catch(() => {});
  }

  const mime = mimeForExt(ext);
  const blob = file.slice(0, file.size, mime);
  const blobUrl = URL.createObjectURL(blob);

  const filename = makeFilename(job.title, ext);

  emit("JOB_READY_TO_SAVE", {
    jobId: job.id,
    blobUrl,
    filename,
    bytes: bytesWritten || file.size,
    format: ext,
    mime,
  });
}

// ---------------------------------------------------------------------------
// Live capture sink (the on-page "Stream" button)
//
// A page whose video only exists as an MSE/`blob:` stream (YouTube is the case
// this exists for) has no fetchable URL for the engine to download. The one
// honest way to save it is to record the element that is already playing, so the
// content script runs a `MediaRecorder`, ships base64 chunks here, and this
// document — the only writer — appends them to OPFS exactly like a live HLS
// recording. Finalizing reuses the ordinary save path, so the finished recording
// lands in the library and downloads like any other job.
// ---------------------------------------------------------------------------

const captures = new Map(); // jobId -> { handle, name, bytes, nextSeq, seen, failed, closing }

function b64ToBytes(b64) {
  const binary = atob(String(b64 || ""));
  const len = binary.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function captureStart(job) {
  const name = `${job.id}.bin`;
  await store.remove(name).catch(() => {});
  const handle = await store.open(name);
  captures.set(job.id, { handle, name, bytes: 0, nextSeq: 0, seen: new Set(), failed: null, closing: false });
  // Register with the active map so the service worker's reconciler sees this
  // recording as running and never parks it as `interrupted` mid-capture. It is
  // driven by the page, not by a runJob promise, so the controller is inert.
  active.set(job.id, { controller: new AbortController(), promise: null });
  // queued -> resolving -> downloading, exactly like a normal job, so the state
  // machine's legality check is never asked to accept a jump.
  progress(job.id, { state: STATE.RESOLVING });
  progress(job.id, { state: STATE.DOWNLOADING, live: true, kind: "capture", segmentsTotal: 0, segmentsDone: 0, bytes: 0 });
  return { ok: true };
}

async function captureChunk({ jobId, data, seq, final }) {
  const entry = captures.get(jobId);
  if (!entry) return { ok: false, error: "no such capture" };
  if (entry.closing) return { ok: false, error: "capture is closing" };
  if (entry.failed) return { ok: false, error: entry.failed };
  let bytes;
  try {
    bytes = b64ToBytes(data);
  } catch (e) {
    entry.failed = `invalid chunk encoding: ${(e && e.message) || e}`;
    return { ok: false, error: entry.failed };
  }
  if (!bytes.length) return { ok: true, seq: seq ?? entry.nextSeq, bytes: entry.bytes };
  const expected = entry.nextSeq;
  if (Number.isInteger(seq)) {
    if (entry.seen.has(seq)) return { ok: false, error: `duplicate capture chunk ${seq}`, duplicate: true };
    if (seq !== expected) return { ok: false, error: `out-of-order capture chunk ${seq}, expected ${expected}` };
  }
  try {
    await entry.handle.append(bytes);
  } catch (e) {
    entry.failed = `could not write chunk: ${(e && e.message) || e}`;
    return { ok: false, error: entry.failed, bytes: entry.bytes };
  }
  if (Number.isInteger(seq)) entry.seen.add(seq);
  entry.nextSeq = expected + 1;
  entry.bytes += bytes.length;
  progress(jobId, { bytes: entry.bytes, live: true, segmentsDone: entry.nextSeq });
  return { ok: true, seq: expected, bytes: entry.bytes, received: entry.nextSeq, final: !!final };
}

async function captureAbort({ jobId }) {
  const entry = captures.get(jobId);
  active.delete(jobId);
  if (!entry) return { ok: true };
  captures.delete(jobId);
  await entry.handle.close().catch((e) => {
    entry.failed = (e && e.message) || String(e);
  });
  await store.remove(entry.name).catch(() => {});
  return { ok: !entry.failed, error: entry.failed || undefined };
}

async function captureClose(job) {
  const entry = captures.get(job.id);
  active.delete(job.id);
  if (!entry) return { ok: false, error: "no such capture" };
  if (entry.closing) return { ok: false, error: "capture is already closing" };
  entry.closing = true;
  captures.delete(job.id);
  let closeErr = null;
  try {
    await entry.handle.close();
  } catch (e) {
    closeErr = (e && e.message) || String(e);
  }
  if (entry.failed || closeErr) {
    await store.remove(entry.name).catch(() => {});
    return { ok: false, error: entry.failed || closeErr || "capture write failed" };
  }
  if (!entry.bytes || !entry.nextSeq) {
    await store.remove(entry.name).catch(() => {});
    return { ok: false, error: "nothing was recorded" };
  }

  progress(job.id, { state: STATE.FINALIZING, bytes: entry.bytes });
  const fmt = job.format === "mp4" ? "mp4" : "webm";
  let outBytes = entry.bytes;
  let outFormat = fmt;
  if (fmt === "mp4") {
    try {
      const head = await readStoreRange(entry.name, 0, Math.min(entry.bytes, 1024 * 1024));
      const sniff = sniffContainer(head);
      if (sniff.kind === "fmp4" || sniff.kind === "mp4-fragment") {
        if (sniff.hasMoov) {
          const plainLen = await remuxStoredToPlain(entry.name, entry.bytes);
          if (plainLen) outBytes = plainLen;
        } else {
          console.warn("[magpie] capture has no moov (started mid-stream); keeping the raw fMP4 capture");
        }
      }
    } catch (e) {
      console.warn("[magpie] capture remux skipped:", (e && e.message) || e);
    }
  }
  let file;
  try {
    const h = await store.open(entry.name);
    try {
      file = await h.getFile();
    } finally {
      await h.close().catch(() => {});
    }
  } catch (e) {
    return { ok: false, error: `could not read the recording: ${(e && e.message) || e}` };
  }
  if (!file || !file.size) {
    await store.remove(entry.name).catch(() => {});
    return { ok: false, error: "the recording is empty" };
  }
  const mime = mimeForExt(outFormat);
  const blob = file.slice(0, file.size, mime);
  const blobUrl = URL.createObjectURL(blob);
  const filename = makeFilename(job.title, outFormat);

  emit("JOB_READY_TO_SAVE", {
    jobId: job.id,
    blobUrl,
    filename,
    bytes: outBytes || file.size,
    format: outFormat,
    mime,
  });
  return { ok: true, format: outFormat, bytes: outBytes || file.size, chunks: entry.nextSeq, partial: !!entry.failed };
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  switch (msg.type) {
    case "OFFSCREEN_START_JOB": {
      startJob(msg.job).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    case "OFFSCREEN_CANCEL_JOB": {
      const a = active.get(msg.jobId);
      if (a) a.controller.abort();
      sendResponse({ ok: !!a });
      return true;
    }
    case "OFFSCREEN_ACTIVE_JOBS": {
      sendResponse({ jobs: [...active.keys()] });
      return true;
    }
    case "OFFSCREEN_PING": {
      sendResponse({ ok: true });
      return true;
    }
    case "OFFSCREEN_LIST_VARIANTS": {
      listVariants(msg.url).then(sendResponse, (e) =>
        sendResponse({ ok: false, error: (e && e.message) || String(e), code: (e && e.code) || null })
      );
      return true;
    }
    case "OFFSCREEN_RELEASE_BLOB": {
      // The SW revokes on download completion; this is the belt-and-braces path.
      try {
        URL.revokeObjectURL(msg.blobUrl);
      } catch {
        /* ignore */
      }
      sendResponse({ ok: true });
      return true;
    }
    case "OFFSCREEN_REMOVE_FILE": {
      store.remove(msg.name).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    case "OFFSCREEN_LIST_FILES": {
      store.list().then((files) => sendResponse({ ok: true, files }), (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    case "OFFSCREEN_CAPTURE_START": {
      captureStart(msg.job).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    case "OFFSCREEN_CAPTURE_CHUNK": {
      captureChunk(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    case "OFFSCREEN_CAPTURE_ABORT": {
      captureAbort(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    case "OFFSCREEN_CAPTURE_CLOSE": {
      captureClose(msg.job).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    default:
      return false;
  }
});

// Tell the SW we are awake, so it can reconcile anything it thought was lost.
emit("OFFSCREEN_READY", {});
