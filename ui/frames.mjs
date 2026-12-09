// ---------------------------------------------------------------------------
// frames.mjs — scene frames for the panel.
//
// Two jobs, one mechanism:
//
//   * a row thumbnail: one representative frame, grabbed once and cached.
//   * a hover filmstrip: a handful of frames spread across the whole video, so
//     the user can see what it contains — the START, the MIDDLE and the END —
//     rather than only the few seconds a hover happens to play.
//
// Why a canvas at all: the browser offers no other way to turn a video into an
// image. Drawing a video to a canvas TAINTS it when the video is cross-origin,
// and a tainted canvas refuses to export. So frames are only ever grabbed from a
// video the panel itself pointed at a `blob:` URL it created from bytes it
// fetched — same-origin by construction. When a preview fell back to the site's
// own URL (a cross-origin video), grabbing is refused and the caller shows
// nothing rather than a broken frame.
//
// Crafted with NP Developer by Nerdy Prince
// ---------------------------------------------------------------------------

/** A frame is this wide at most; tall is derived from the video's aspect. */
const FRAME_MAX_W = 320;
/** Never grab more than this many frames for one filmstrip. */
export const FRAME_MAX_COUNT = 8;
/** How long to wait for a seek to land before giving up on that frame. */
const SEEK_TIMEOUT_MS = 4000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** True when the element is playing from a URL this page may draw to a canvas. */
function drawable(video) {
  if (!video || !video.videoWidth || !video.videoHeight) return false;
  const src = video.currentSrc || video.src || "";
  // blob: and data: are same-origin; anything else may taint the canvas.
  return src.startsWith("blob:") || src.startsWith("data:");
}

/**
 * Wait until `video` has enough data for a frame, or time out.
 * Returns true when a frame can be drawn.
 */
async function waitForFrame(video, timeoutMs = SEEK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (video.readyState >= 2 && video.videoWidth) return true;
    await sleep(60);
  }
  return video.readyState >= 2 && !!video.videoWidth;
}

/** Seek and wait for the seek to settle. Returns false on timeout. */
function seekTo(video, time) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      video.removeEventListener("seeked", onSeeked);
      clearTimeout(timer);
      resolve(ok);
    };
    const onSeeked = () => finish(true);
    const timer = setTimeout(() => finish(false), SEEK_TIMEOUT_MS);
    video.addEventListener("seeked", onSeeked);
    try {
      video.currentTime = time;
    } catch (e) {
      finish(false);
    }
  });
}

/** Draw the current frame of `video` into an offscreen canvas as a blob URL. */
async function paint(video) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return "";
  const scale = Math.min(1, FRAME_MAX_W / vw);
  const w = Math.max(1, Math.round(vw * scale));
  const h = Math.max(1, Math.round(vh * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  try {
    ctx.drawImage(video, 0, 0, w, h);
  } catch (e) {
    // A tainted canvas (cross-origin video) throws here, not at toBlob.
    return "";
  }
  const blob = await new Promise((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), "image/jpeg", 0.72);
    } catch (e) {
      resolve(null);
    }
  });
  if (!blob || !blob.size) return "";
  return URL.createObjectURL(blob);
}

/**
 * Grab one frame at `time` from a video that is already loaded. Returns a blob
 * URL (owned by the caller) or "" when nothing could be drawn.
 *
 * The video is paused while it is scrubbed and its original position restored
 * afterwards, so a grab never visibly disturbs whatever it was playing.
 */
export async function grabFrame(video, time) {
  if (!drawable(video)) return "";
  if (!(await waitForFrame(video))) return "";
  const wasPaused = video.paused;
  const resumeAt = video.currentTime;
  try {
    video.pause();
  } catch (e) {
    /* not playing */
  }
  const at = Math.max(0, Math.min(Number(time) || 0, (video.duration || 0) - 0.05));
  const ok = await seekTo(video, at);
  const url = ok ? await paint(video) : "";
  // Put it back where it was, whatever the outcome.
  try {
    video.currentTime = resumeAt;
    if (!wasPaused) video.play().catch(() => {});
  } catch (e) {
    /* gone */
  }
  return url;
}

/**
 * Evenly spaced sample times across the video, biased to the interior so a
 * frame is never taken from a black lead-in or the very last sliver.
 *
 * @param {number} duration seconds
 * @param {number} count how many frames are wanted
 * @returns {number[]} times, ascending
 */
export function sceneTimes(duration, count) {
  const total = Number(duration);
  const n = Math.max(1, Math.min(FRAME_MAX_COUNT, Math.round(count) || 1));
  if (!Number.isFinite(total) || total <= 0) {
    // Duration unknown: probe a fixed few seconds in.
    return [1, 3, 6, 10, 15, 20, 25, 30].slice(0, n);
  }
  const pad = Math.min(total * 0.06, 2);
  const span = Math.max(0.1, total - pad * 2);
  if (n === 1) return [pad + span * 0.1];
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(pad + (span * i) / (n - 1));
  return out;
}

/**
 * Build a filmstrip: one frame from each of `times`, in order. Frames that
 * could not be produced are omitted. Returns `{ frames: [{ time, url }], revoke }`
 * where `revoke()` frees every blob URL it created.
 */
export async function grabStrip(video, times) {
  const frames = [];
  for (const time of times || []) {
    const url = await grabFrame(video, time);
    if (url) frames.push({ time, url });
  }
  return {
    frames,
    revoke() {
      for (const f of frames) {
        try {
          URL.revokeObjectURL(f.url);
        } catch (e) {
          /* already gone */
        }
      }
    },
  };
}
