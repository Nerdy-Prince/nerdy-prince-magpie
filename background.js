// ---------------------------------------------------------------------------
// Service worker: orchestration, persistence and download handoff.
//
// The SW owns NO network work and no long-running loop. Chrome evicts it after
// ~30s idle, so everything that must survive lives in storage:
//
//   chrome.storage.session  scan results, per tab. Cleared when the browser
//                           closes — exactly the lifetime of a tab's list.
//   chrome.storage.local    jobs and settings. Survives restarts, so finished
//                           downloads stay in history.
//
// On every wake-up the SW reconciles persisted jobs against what the offscreen
// document is actually running. Anything that was running while the SW slept
// and is no longer running becomes `interrupted` with a Resume button.
// ---------------------------------------------------------------------------

import { pickOverlayRow, resolveOverlayHls } from "./core/overlay-target.mjs";
import { createJob, transition, canTransition, STATE, ERROR, isExpiredUrlError } from "./core/job.mjs";
import { classify, KIND, MEDIA_EXT_PATTERN, HLS_EXTENSIONS, DASH_EXTENSIONS, DIRECT_EXTENSIONS, extOf, isAudioOnlyExt } from "./core/classify.mjs";
import { isFragmentFilename, xAssetKey, xMediaKey } from "./core/sniff.mjs";
import { YT_WATCH, youtubeId, youtubeIdFromHtml, extractPlayerResponse, visitorDataFromHtml, youtubePlayerRequest, youtubeSummary, youtubeChoices, youtubeVariantUri, pickYoutubeTracks } from "./core/youtube.mjs";
import { isAudioRenditionUrl } from "./core/hls.mjs";
import { sanitizeSubfolder } from "./core/name.mjs";
import { evaluateMediaEndpoint, networkStatus, sanitizeExceptions } from "./core/network-policy.mjs";

const OFFSCREEN_PATH = "offscreen/offscreen.html";
const SCAN_PREFIX = "scan:";
const JOBS_KEY = "jobs";
const SETTINGS_KEY = "settings";
const DNR_PREFIX = "dnr:";
/**
 * Pending download handoffs, keyed by downloadId.
 *
 * These live in `storage.session`, not in a module variable, because the
 * service worker is evicted after ~30s idle and this map is what connects a
 * finished `chrome.downloads` entry back to its job. Kept in memory, an
 * eviction during a download meant `onChanged` fired for an id nobody knew and
 * the job sat in `finalizing` forever. The session area is the right scope: a
 * download cannot outlive the browser session it started in.
 */
const BLOBS_KEY = "blobUrls";
const DNR_SEQ_KEY = "dnrSeq";

/**
 * How long a job may sit in a running state without the offscreen document
 * having confirmed it.
 *
 * Starting a job persists it first and hands it to the offscreen document
 * second, and the offscreen document reports it as live only once its own
 * startup has finished. A reconciliation in that window would see a job that is
 * definitely running and call it interrupted, so anything this fresh is left
 * alone; the next reconcile — the offscreen document registers itself on load —
 * picks it up.
 */
const RECONCILE_GRACE_MS = 20000;

/**
 * How long a stopped live recording may take to hand its file over before the
 * backstop in `armStopWatchdog` parks it as `interrupted`. Finalizing a
 * recording is a local remux/verify of bytes already on disk, so seconds.
 */
const STOP_GRACE_MS = 8000;

const DEFAULTS = {
  subfolder: "Magpie",
  concurrency: 4,
  maxHistory: 200,
  // Live recording caps, copied onto every live job. 0 means "no limit" in
  // each case; a 0 pollIntervalMs lets the engine follow the playlist's own
  // target duration, which is the only value that adapts to the stream.
  liveMaxSec: 0,
  liveMaxBytes: 0,
  pollIntervalMs: 0,
  localExceptions: [],
};

const RUNNING_STATES = [STATE.QUEUED, STATE.RESOLVING, STATE.DOWNLOADING, STATE.VERIFYING, STATE.FINALIZING];
const FINISHED_STATES = [STATE.DONE, STATE.FAILED, STATE.UNSUPPORTED];

/** OPFS files are named after their job. */
const FILE_SUFFIX = ".bin";
/**
 * How many completed downloads keep their bytes in the profile. They are what
 * makes an offline preview and an instant re-download possible, so the newest
 * few are worth the disk — but only the newest few: with unlimitedStorage and
 * no ceiling, every finished job would otherwise sit there forever.
 */
const KEEP_FINISHED_FILES = 6;

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

async function getSettings() {
  const { [SETTINGS_KEY]: saved } = await chrome.storage.local.get(SETTINGS_KEY);
  const merged = { ...DEFAULTS, ...(saved || {}) };
  merged.localExceptions = sanitizeExceptions(merged.localExceptions);
  return merged;
}

async function listJobs() {
  const { [JOBS_KEY]: jobs } = await chrome.storage.local.get(JOBS_KEY);
  return jobs || {};
}

/**
 * All job writes funnel through one promise chain, so two rapid progress
 * messages from the offscreen document cannot clobber each other's updates.
 */
let jobChain = Promise.resolve();

function withJobs(fn) {
  const run = async () => {
    const jobs = await listJobs();
    const result = await fn(jobs);
    const dropped = await pruneHistory(jobs);
    await chrome.storage.local.set({ [JOBS_KEY]: jobs });
    await removeJobFiles(dropped);
    return result;
  };
  jobChain = jobChain.then(run, run);
  return jobChain;
}

function saveJob(job) {
  return withJobs((jobs) => {
    jobs[job.id] = { ...job, updatedAt: Date.now() };
    return jobs[job.id];
  });
}

function updateJob(id, fn) {
  return withJobs((jobs) => {
    const job = jobs[id];
    if (!job) return null;
    const next = fn(job) || job;
    jobs[id] = { ...next, updatedAt: Date.now() };
    return jobs[id];
  });
}

/**
 * Drop the oldest finished jobs once the list is over its ceiling.
 * Returns the ids that were dropped, so their offscreen copies can go too —
 * a record without a file is a leak, and a file without a record is garbage.
 */
async function pruneHistory(jobs) {
  const settings = await getSettings();
  const entries = Object.values(jobs);
  if (entries.length <= settings.maxHistory) return [];
  const finished = entries
    .filter((j) => FINISHED_STATES.includes(j.state))
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  let excess = entries.length - settings.maxHistory;
  const dropped = [];
  for (const j of finished) {
    if (excess <= 0) break;
    delete jobs[j.id];
    dropped.push(j.id);
    excess--;
  }
  return dropped;
}

/**
 * Delete the offscreen copies belonging to jobs that no longer exist.
 * Deliberately does not create the offscreen document: if it is not running
 * there is nothing to clean up in this session.
 */
async function removeJobFiles(ids) {
  for (const id of ids || []) {
    if (!id) continue;
    try {
      await chrome.runtime.sendMessage({ type: "OFFSCREEN_REMOVE_FILE", name: `${id}${FILE_SUFFIX}` });
    } catch (e) {
      return;
    }
  }
}

/**
 * Reconcile the offscreen store with the job list.
 *
 * A file is kept while its job can still use it: queued or running (obviously),
 * and paused or interrupted, because resuming reads the bytes back. Of the
 * completed jobs only the newest KEEP_FINISHED_FILES keep their copy — those
 * feed the offline peek and a re-download from disk. Everything else, including
 * files whose job record is gone, is deleted.
 */
async function sweepFiles() {
  let files;
  try {
    const reply = await chrome.runtime.sendMessage({ type: "OFFSCREEN_LIST_FILES" });
    files = reply && Array.isArray(reply.files) ? reply.files : null;
  } catch (e) {
    return;
  }
  if (!files || !files.length) return;

  const jobs = await listJobs();
  const entries = Object.values(jobs).filter((job) => job && job.id);
  const keep = new Set();
  for (const job of entries) {
    if (!FINISHED_STATES.includes(job.state)) keep.add(job.id);
  }
  entries
    .filter((job) => job.state === STATE.DONE)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, KEEP_FINISHED_FILES)
    .forEach((job) => keep.add(job.id));

  for (const file of files) {
    const name = String((file && file.name) || "");
    if (!name.endsWith(FILE_SUFFIX)) continue;
    if (keep.has(name.slice(0, -FILE_SUFFIX.length))) continue;
    try {
      await chrome.runtime.sendMessage({ type: "OFFSCREEN_REMOVE_FILE", name });
    } catch (e) {
      return;
    }
  }
}

/**
 * Apply a state change, refusing impossible transitions rather than storing
 * one. A rejected change is dropped: the persisted state stays truthful.
 */
function applyState(job, to, patch = {}) {
  if (!to || to === job.state) return { ...job, ...patch, updatedAt: Date.now() };
  if (!canTransition(job.state, to)) {
    // Dropping an impossible transition keeps the stored state truthful, but it
    // must not be silent: a swallowed rejection hides a real state-machine bug
    // (a cancel during verify/finalize, for example, used to vanish here).
    console.warn(`[magpie] refused transition ${job.state} -> ${to} for job ${job.id}`);
    return job;
  }
  return transition(job, to, patch);
}

/** Broadcast to every open UI. No UI open is normal, not an error. */
function broadcast(message) {
  try {
    chrome.runtime.sendMessage(message).catch(() => {});
  } catch {
    /* no receiving end */
  }
}

/** Coercions shared by the overlay/capture helpers, mirroring the panel's. */
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v) => (typeof v === "string" ? v : "");

/**
 * HLS master playlist URLs the overlay has resolved. A master is the whole
 * video (it carries the audio); its children — a demuxed audio rendition, a
 * single video variant — are only pieces. Knowing which URLs are masters lets
 * the one-click download rank the whole video above a piece of it.
 */
const masterishUrls = new Set();

// ---------------------------------------------------------------------------
// Scan results, per tab (session storage)
// ---------------------------------------------------------------------------

async function readScan(tabId) {
  const { [SCAN_PREFIX + tabId]: entry } = await chrome.storage.session.get(SCAN_PREFIX + tabId);
  return entry || { tabId, items: [], updatedAt: 0, pageUrl: "" };
}

/**
 * Serialize every read-modify-write of a tab's scan.
 *
 * `addDetected`, `noteStreamAlive` and `markUnavailable` each read the entry,
 * mutate it, and write it back — and webRequest fires them concurrently, one per
 * request. Without this lock two sightings that overlap read the same snapshot
 * and the second write silently discards the first item: the classic lost
 * update. On a page that loads its media in a burst this dropped genuine finds,
 * and a 403/404 arriving in the same burst could be stepped over by a later
 * write. The lock is a per-tab promise chain, so the mutations run one at a time
 * in arrival order and none is lost.
 */
const scanLocks = new Map(); // tabId -> tail of the promise chain
function withScanLock(tabId, fn) {
  const prev = scanLocks.get(tabId) || Promise.resolve();
  const run = prev.then(fn, fn);
  // Keep the chain alive but never let one rejection poison the next waiter.
  scanLocks.set(tabId, run.then(() => {}, () => {}));
  return run;
}

async function writeScan(tabId, entry) {
  const next = { ...entry, tabId, updatedAt: Date.now() };
  await chrome.storage.session.set({ [SCAN_PREFIX + tabId]: next });
  updateBadge(tabId, next.items);
  // The panel also listens to `storage.onChanged` for this key, so broadcasting
  // here too made every write render twice. Storage is the single channel.
  return next;
}

async function updateBadge(tabId, items) {
  try {
    // The badge is the panel's promise: its number must equal the rows the panel
    // will draw. A `blob:` placeholder (and any address-less sighting) is not a
    // row, so it must not be counted — otherwise the badge says "3" over an empty
    // list while the page's real streams are still being discovered.
    const count = (items || []).filter((i) => i && !i.placeholder && i.url).length;
    await chrome.action.setBadgeText({ tabId, text: count ? String(count) : "" });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#2f6f4f" });
  } catch {
    /* tab closed */
  }
}

/**
 * Query parameters that carry a per-request signature, token or expiry.
 *
 * A signed media URL rotates these on every view, so keying an item on the whole
 * query string produced a fresh row for the same video on each request. The
 * fragments are dropped from the *key* only; the item keeps its full URL.
 */
const VOLATILE_PARAMS = /^(token|t|sig|signature|sign|expires?|exp|hdntl|hdnts|hash|auth|authorization|policy|skoid|key-pair-id|x-amz-[a-z-]+|x-goog-[a-z-]+|x-oss-[a-z-]+|__token__|md5|ts|_|cb|cachebust|rand|nonce)$/i;

/**
 * The first long numeric id inside a URL — the page's own handle for its media.
 *
 * A page that publishes a still image for a video almost always names it after
 * the same media id it uses for the stream: Twitter's
 * `/amplify_video_thumb/2130335162206449664/img/x.jpg` beside
 * `/amplify_video/2130335162206449664/pl/y.m3u8` is the canonical case. That
 * shared id is what lets a poster be attached to the *right* row on a page with
 * a dozen players, instead of whichever row arrived first. A short or
 * coincidental overlap deliberately does not count (8+ digits): showing one
 * video's still on another's row would be a lie, and a missing thumbnail is far
 * better than a wrong one.
 */
function idTokenOf(url) {
  const m = String(url || "").match(/\d{8,}/);
  return m ? m[0] : "";
}
/**
 * The dedupe key for a URL.
 *
 * The fragment is irrelevant. Only parameters whose *name* is a known signing
 * parameter are dropped, so a rotating signed URL stays one row; every other
 * query parameter is kept — even when its value looks like an opaque hash —
 * because an unknown parameter can genuinely select a different video
 * (`?media=<hashA>` vs `?media=<hashB>`). Dropping opaque values by their
 * shape merged two different videos into one row, so clicking one of them
 * downloaded the other one.
 */
function normalizeUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return String(url || "");
  }
  u.hash = "";
  const keep = [];
  for (const [name, value] of u.searchParams) {
    if (VOLATILE_PARAMS.test(name)) continue;
    keep.push([name, value]);
  }
  keep.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const search = new URLSearchParams();
  for (const [name, value] of keep) search.append(name, value);
  u.search = search.toString();
  return u.href;
}

function guessTitle(url) {
  try {
    const p = new URL(url).pathname.split("/").filter(Boolean).pop() || "video";
    return decodeURIComponent(p);
  } catch {
    return "video";
  }
}

/**
 * Add or merge a detected item. One row per normalized URL, so the same video
 * reported by the DOM, by Resource Timing and by webRequest merges into one.
 */
async function addDetected(tabId, incoming) {
  return withScanLock(tabId, () => addDetectedLocked(tabId, incoming));
}

async function addDetectedLocked(tabId, incoming) {
  if (xMediaKey(incoming?.url)) return null;
  const scan = await readScan(tabId);
  // The YouTube system owns its row. Generic policy/sibling checks are for
  // arbitrary media, not a watch URL; never create a second generic row.
  if (incoming && (incoming.kind === "youtube" || incoming.youtube)) {
    const id = incoming?.youtube?.id || youtubeId(incoming?.url || "");
    if (!id) return null;
    const yt = { ...(incoming.youtube || {}), id };
    const existing = scan.items.find(i => i.youtube && i.youtube.id === id);
    const base = existing || {
      id: `yt_${id}`, tabId, frameId: incoming.frameId ?? 0,
      pageUrl: incoming.pageUrl || scan.pageUrl || "", url: `https://www.youtube.com/watch?v=${id}`,
      normalized: `youtube:${id}`, kind: "youtube", title: incoming.title || "YouTube",
      variants: [], duration: 0, drm: null, status: "ready", note: "",
      poster: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, sources: ["youtube"],
      discoveredAt: Date.now(),
    };
    const next = {
      ...base, ...incoming, id: base.id, url: `https://www.youtube.com/watch?v=${id}`,
      normalized: `youtube:${id}`, kind: "youtube", youtube: yt,
      title: incoming.title || base.title || "YouTube", duration: incoming.duration || base.duration || 0,
      poster: incoming.poster || base.poster || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      status: yt.status === "unsupported" ? "unsupported" : "ready",
      note: yt.status === "unsupported" ? (yt.error || (incoming.note || "")) : "",
      discoveredAt: base.discoveredAt || Date.now(),
    };
    if (existing) Object.assign(existing, next);
    else scan.items.push(next);
    if (incoming.pageUrl) scan.pageUrl = incoming.pageUrl;
    await writeScan(tabId, scan);
    return existing || next;
  }
  if (incoming && incoming.url && !incoming.isBlob) {
    const settings = await getSettings();
    const verdict = evaluateMediaEndpoint(incoming.url, {
      contentType: incoming.contentType || "",
      hasMediaExtension: TRACKED_EXT.test(incoming.url),
      evidence: incoming.source === "network" ? "network-media" : incoming.source === "dom" ? "dom-media" : incoming.source || "unknown",
      exceptions: settings.localExceptions || [],
    });
    if (!verdict.allowed) return null;
  }

  // A segment is never a video row when its playlist is present (or was just
  // requested). webRequest already applies this rule before calling us; the
  // content script also reports performance resource-timing entries directly
  // as DETECTED, which bypassed that gate and let HLS/DASH segments leak into
  // the scan as phantom videos. Apply the same sibling rule here so every
  // entry path is covered.
  if (incoming.url && (SEGMENT_EXT.test(incoming.url) || SOFT_SEGMENT_EXT.test(incoming.url))) {
    if (scanHasPlaylistSibling(tabId, scan, incoming.url)) return null;
  }
  // A `.mp4`/`.webm` whose filename marks it as an init/segment/fragment
  // (`init.mp4`, `seg-001.mp4`, `chunk-00001.mp4`) is not a video either when
  // a playlist lives beside it (or was just requested).
  if (incoming.url && isFragmentFilename(incoming.url) && scanHasPlaylistSibling(tabId, scan, incoming.url)) {
    return null;
  }

  // blob: URLs are NEVER offered for download. We record only that a player
  // exists, so the panel can explain that the real URL will appear once the
  // underlying network requests are seen.
  //
  // One placeholder per *video*, not one per tab: a feed (Twitter's timeline is
  // the case this exists for) holds several players at once, each with its own
  // still image, and each real stream must be able to claim its own poster when
  // it arrives. Identity is the media id the page put in the poster URL, which
  // repeats in the stream URL; a blob with no recognisable id gets one shared
  // anonymous slot rather than a row that can never be matched.
  if (incoming.isBlob) {
    const posterId = idTokenOf(incoming.poster);
    const key = posterId ? `id:${posterId}` : "anon";
    const existing = scan.items.find((i) => i.placeholder && (i.posterId ? `id:${i.posterId}` : "anon") === key);
    if (existing) {
      // The player re-reported itself (a re-scan, a resize): its still image is
      // the only field that can have appeared since, so update only that.
      if (incoming.poster && !existing.poster) {
        existing.poster = incoming.poster;
        await writeScan(tabId, scan);
      }
      return null;
    }

    // The other order: the page fetched its stream *before* this frame reported
    // the element (a late-injected content script, or a re-scan after playback
    // began). Rather than park a placeholder nothing will ever claim, the poster
    // and duration are handed straight to the row that already owns this id.
    if (posterId) {
      const row = scan.items.find((i) => !i.placeholder && i.posterId === posterId);
      if (row) {
        let touched = false;
        if (incoming.poster && !row.poster) {
          row.poster = incoming.poster;
          touched = true;
        }
        if (incoming.duration && !row.duration) {
          row.duration = incoming.duration;
          touched = true;
        }
        if (touched) await writeScan(tabId, scan);
        return null;
      }
    }

    const item = {
      id: `blob_${tabId}_${Date.now().toString(36)}`,
      tabId,
      frameId: incoming.frameId ?? 0,
      pageUrl: incoming.pageUrl || "",
      url: "",
      normalized: "",
      kind: "unresolved",
      placeholder: true,
      posterId,
      // A blob player has no name of its own, so the page title is the one
      // label that tells the user which page it belongs to.
      title: incoming.pageTitle || incoming.title || "",
      // The element usually carries the page-generated still (Twitter's amplify
      // poster, say) and sometimes a duration. They are kept here because the
      // real stream request that replaces this placeholder is a bare m3u8/mp4
      // fetch with neither, so this is the only chance to capture them.
      poster: incoming.poster || "",
      duration: incoming.duration || 0,
      variants: [],
      drm: null,
      status: "resolving",
      note: "This player feeds MediaSource from a blob: URL. The real media URL appears here once its network requests are seen.",
      sources: ["dom"],
      discoveredAt: Date.now(),
    };
    scan.items.push(item);
    if (incoming.pageUrl) scan.pageUrl = incoming.pageUrl;
    await writeScan(tabId, scan);
    return item;
  }

  const normalized = normalizeUrl(incoming.url);
  if (!normalized) return null;

  const failures = earlyFailures.get(tabId);
  const failure = failures?.get(incoming.url);
  if (incoming.source === "network") failures?.delete(incoming.url);
  const unavailable = incoming.source !== "network" && failure && failure.until > Date.now();
  const existing = scan.items.find((i) => i.normalized === normalized);
  if (existing) {
    let touched = false;
    if (incoming.drm && !existing.drm) {
      existing.drm = incoming.drm;
      touched = true;
    }
    if (!existing.audioRendition && isAudioRenditionUrl(incoming.url)) {
      existing.audioRendition = true;
      touched = true;
    }
    if (incoming.duration && !existing.duration) {
      existing.duration = incoming.duration;
      touched = true;
    }
    // A later sighting can carry a poster the first one lacked (and vice-versa),
    // so the row keeps the still image once it has one from any source.
    if (incoming.poster && !existing.poster) {
      existing.poster = incoming.poster;
      touched = true;
    }
    const named = incoming.itemTitle || incoming.title;
    if (named && !existing.title) {
      existing.title = named;
      touched = true;
    }
    if (typeof incoming.frameId === "number" && existing.frameId == null) {
      existing.frameId = incoming.frameId;
      touched = true;
    }
    // A later, more specific classification (a webRequest content-type after a
    // bare DOM sighting) must be allowed to correct the stored kind. A `video/mp2t`
    // response is a transport stream even when the URL ends in `.mp4`: keep the
    // stored kind but mark the item so the downloader names and converts it right.
    if (incoming.contentType) {
      const cls = classify({ url: incoming.url, contentType: incoming.contentType });
      if (cls.kind !== "unresolved" && cls.kind !== existing.kind) {
        existing.kind = cls.kind;
        existing.contentType = incoming.contentType;
        touched = true;
      }
      if (cls.ext === "ts" && cls.via === "mime" && existing.contentType !== incoming.contentType) {
        existing.contentType = incoming.contentType;
        touched = true;
      }
    }
    // A repeated DOM scan is not a successful request.
    if (existing.status === "gone" && incoming.source === "network") {
      existing.status = "ready";
      existing.note = "";
      touched = true;
    }
    const src = incoming.source || "dom";
    if (!existing.sources.includes(src)) {
      existing.sources.push(src);
      touched = true;
    }
    if (touched) await writeScan(tabId, scan);
    return existing;
  }

  const cls = classify({ url: incoming.url, contentType: incoming.contentType || "" });
  const explicitTitle = incoming.itemTitle || incoming.title || "";
  const item = {
    id: `it_${tabId}_${Math.random().toString(36).slice(2, 10)}`,
    tabId,
    frameId: incoming.frameId ?? 0,
    pageUrl: incoming.pageUrl || scan.pageUrl || "",
    url: incoming.url,
    normalized,
    kind: cls.kind,
    title: explicitTitle || guessTitle(incoming.url),
    variants: [],
    duration: incoming.duration || 0,
    drm: incoming.drm || null,
    status: unavailable ? "gone" : "ready",
    note: unavailable ? failure.reason : "",
    poster: incoming.poster || "",
    // The page's own id for this media, taken from the URL it fetched. It is
    // what lets this row claim the right blob placeholder (and therefore the
    // right still image) on a page with several players.
    posterId: idTokenOf(incoming.poster) || idTokenOf(incoming.url),
    contentType: incoming.contentType || "",
    sources: [incoming.source || "dom"],
    audioRendition: isAudioRenditionUrl(incoming.url),
    discoveredAt: Date.now(),
    lastPlayedAt: activeProbes.some((pr) => pr.tabId === tabId) ? Date.now() : 0,
  };
  // The real URL for a page whose player was flagged as a blob source: that
  // placeholder has served its purpose, so it is retired rather than lingering.
  // It may still be the only place the page's poster, title and duration were
  // ever seen (Twitter's blob element carries the poster, the m3u8 request does
  // not), so those are carried onto the real row rather than thrown away with it.
  //
  // Retirement is matched, not blind: on a page with several players the stream
  // claims the placeholder that shares its media id, so each row gets its own
  // still image. A stream whose id matches no placeholder (an ad, a player whose
  // element was never seen) retires the anonymous slot if there is one, and
  // otherwise simply joins the list — no unrelated row is claimed for it.
  const mine = item.posterId;
  const placeholders = scan.items.filter((i) => i.placeholder);
  const claimed =
    (mine && placeholders.find((i) => i.posterId === mine)) ||
    (placeholders.length === 1 ? placeholders[0] : null);
  if (claimed) {
    if (!item.poster && claimed.poster) item.poster = claimed.poster;
    if (!item.duration && claimed.duration) item.duration = claimed.duration;
    // Only when this sighting had no name of its own: an explicit `itemTitle`
    // (a `<video title>` or the label the page gave the element) outranks the
    // generic page title, but a bare guessed filename must not.
    if (!explicitTitle && claimed.title) item.title = claimed.title;
    scan.items = scan.items.filter((i) => i !== claimed);
  }
  scan.items.push(item);
  if (cls.kind === KIND.HLS || cls.kind === KIND.DASH) pruneSegmentRows(scan, incoming.url);
  if (incoming.pageUrl) scan.pageUrl = incoming.pageUrl;
  await writeScan(tabId, scan);
  return item;
}

// ---------------------------------------------------------------------------
// Network observation. MV3 webRequest is observe-only: we classify responses,
// we never modify or block them. Header rewriting is done with DNR (below).
// ---------------------------------------------------------------------------

// Built from core/classify.mjs's canonical list, so the observation filter can
// never be narrower than what the classifier and the content script understand.
const TRACKED_EXT = new RegExp(`\\.${MEDIA_EXT_PATTERN}(?:[?#]|$)`, "i");
const OBSERVED_TYPES = ["media", "xmlhttprequest", "other"];

/**
 * Media segments: the pieces a playlist is made of, never a video of their own.
 *
 * A `.ts`/`.m4s`/`.m4v`/`.aac` fetch is almost always one segment of an HLS or
 * DASH stream whose playlist is already a row. Offering each of the hundreds of
 * segments as its own "video" was the single biggest source of clutter and of
 * wasted detection work. They are observed (so a sibling request can prove the
 * playlist alive) but never promoted to a row on their own.
 */
const SEGMENT_EXT = /\.(ts|m4s|cmfv|cmfa|cmft)(?:[?#]|$)/i;

// Extensions that are *usually* HLS/DASH segments but can also be a whole
// standalone file: a `.m4v` video or an `.m4a`/`.aac` audio file fetched via
// fetch/XHR with no DOM element and no playlist is a real file, not a segment.
// Unconditionally demoting them (in SEGMENT_EXT) meant such a file could never
// become a row. They are demoted to "segment" ONLY when an HLS/DASH playlist
// already exists in the same directory - exactly when they really are that
// playlist's pieces. This keeps the clutter fix without losing a real file.
const SOFT_SEGMENT_EXT = /\.(m4v|m4a|aac)(?:[?#]|$)/i;

/**
 * Is a playlist already a row in this tab, in the same directory as `url`?
 *
 * A segment can also be one level below its playlist (`/hls/v0/seg0.ts` beside
 * `/hls/master.m3u8`), so the playlist's own directory OR its parent directory
 * matches. Treating only the exact directory let segment URLs leak into the
 * scan as separate "videos" whenever the playlist sat one level up.
 */
/**
 * Playlist URLs requested recently in each tab.
 *
 * During an HLS/DASH startup burst the segments can race ahead of the playlist
 * *response*, so the scan has no playlist row yet when the first segment
 * arrives. Remembering every playlist URL seen in onBeforeRequest closes that
 * race without delaying anything: the segment already knows its playlist is in
 * flight and is not promoted to a phantom "video" row.
 */
const recentPlaylists = new Map(); // tabId -> [{ url, at }]
function notePlaylistSighting(tabId, url) {
  if (tabId == null || tabId < 0 || !PLAYLIST_RE.test(String(url || ""))) return;
  const now = Date.now();
  const list = (recentPlaylists.get(tabId) || []).filter((e) => now - e.at < 15000 && e.url !== url);
  list.push({ url, at: now });
  if (list.length > 30) list.splice(0, list.length - 30);
  recentPlaylists.set(tabId, list);
}

async function playlistSiblingExists(tabId, url) {
  const base = segmentDir(url);
  if (!base) return false;
  const parent = parentDir(base);
  const scan = await readScan(tabId);
  const matchesDir = (u) => {
    const dir = segmentDir(u);
    return dir === base || (parent && dir === parent);
  };
  if (scan.items.some((i) => i && !i.placeholder && i.url && PLAYLIST_RE.test(i.url) && matchesDir(i.url))) {
    return true;
  }
  const recent = recentPlaylists.get(tabId) || [];
  const now = Date.now();
  return recent.some((e) => now - e.at < 15000 && matchesDir(e.url));
}

/** Does this scan/recent state already know a playlist in the segment's directory? */
function scanHasPlaylistSibling(tabId, scan, url) {
  const base = segmentDir(url);
  if (!base) return false;
  const parent = parentDir(base);
  const matchesDir = (u) => {
    const dir = segmentDir(u);
    return dir === base || (parent && dir === parent);
  };
  if ((scan.items || []).some((i) => i && !i.placeholder && i.url && PLAYLIST_RE.test(i.url) && matchesDir(i.url))) {
    return true;
  }
  const recent = recentPlaylists.get(tabId) || [];
  const now = Date.now();
  return recent.some((e) => now - e.at < 15000 && matchesDir(e.url));
}

/** Drop segment rows that belong to a playlist now present in the scan. */
function pruneSegmentRows(scan, playlistUrl) {
  const dir = segmentDir(playlistUrl);
  if (!dir) return;
  scan.items = (scan.items || []).filter((i) => {
    if (!i || !i.url) return true;
    if (!(SEGMENT_EXT.test(i.url) || SOFT_SEGMENT_EXT.test(i.url))) return true;
    try {
      return !i.url.startsWith(dir);
    } catch {
      return true;
    }
  });
}

/** The directory one level above a trailing-slash directory URL. */
function parentDir(dir) {
  if (!dir || dir.endsWith("://")) return "";
  const trimmed = dir.endsWith("/") ? dir.slice(0, -1) : dir;
  const cut = trimmed.lastIndexOf("/");
  if (cut < 0) return "";
  return trimmed.slice(0, cut + 1);
}


/**
 * Is this URL a *playlist or a standalone file*, rather than a segment?
 *
 * A `.m3u8`/`.mpd` always qualifies. A direct file (`.mp4`, `.webm`, `.mkv`, …)
 * qualifies: it is a whole video. A segment does not — unless it is the only
 * thing we ever see and no playlist exists, which `isOnlyCandidate` handles
 * downstream. The classifier still decides the final kind.
 */
const PLAYLIST_RE = new RegExp(`\\.(?:${[...HLS_EXTENSIONS, ...DASH_EXTENSIONS].join("|")})(?:[?#]|$)`, "i");

/**
 * Is this URL a *playlist or a standalone file*, rather than a segment?
 *
 * A playlist always qualifies. A direct file (`.mp4`, `.webm`, `.mkv`, …)
 * qualifies: it is a whole video. A segment does not. The classifier still
 * decides the final kind.
 */
function isDownloadableCandidate(url) {
  return PLAYLIST_RE.test(url) || !SEGMENT_EXT.test(url);
}


const inFlight = new Map(); // requestId -> { url, frameId, tabId, time }
// Request ids that already produced a real response (status < 400). A later
// `onErrorOccurred` for the same id is a *post-response* abort — the classic
// MSE facade, where the browser aborts a range read after the player stopped
// using it — and must never be mistaken for the URL having died.
const completedReqs = new Set();

function rememberCompleted(requestId) {
  completedReqs.add(requestId);
  if (completedReqs.size > 600) {
    // A Set iterates in insertion order, so the first entries are the oldest.
    let excess = completedReqs.size - 600;
    for (const id of completedReqs) {
      completedReqs.delete(id);
      if (--excess <= 0) break;
    }
  }
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (!TRACKED_EXT.test(details.url) && details.type !== "media") return;
    noteProbeTraffic(details.tabId, details.url);
    notePlaylistSighting(details.tabId, details.url);
    inFlight.set(details.requestId, {
      url: details.url,
      frameId: details.frameId,
      tabId: details.tabId,
      time: Date.now(),
    });
    // A hard cap, oldest-first: the old code only pruned entries older than two
    // minutes, so a busy tab could sit above the cap forever.
    if (inFlight.size > 400) {
      const oldest = [...inFlight.entries()].sort((a, b) => a[1].time - b[1].time);
      for (let i = 0; i < oldest.length - 400; i += 1) inFlight.delete(oldest[i][0]);
    }
  },
  { urls: ["<all_urls>"], types: OBSERVED_TYPES }
);

chrome.webRequest.onResponseStarted.addListener(
  async (details) => {
    const req = inFlight.get(details.requestId);
    inFlight.delete(details.requestId);
    if (!req || details.tabId < 0) return;

    const contentType = headerValue(details.responseHeaders, "content-type");
    const status = details.statusCode || 0;
    const cls = classify({ url: details.url, contentType });
    if (cls.kind === "unresolved") return;

    // A served response is proof the URL works right now. Remember it so a
    // teardown abort afterwards is not read as the URL dying.
    if (status < 400) rememberCompleted(details.requestId);

    // A playlist or a whole file is a row. A segment is not: it only proves the
    // stream it belongs to is alive, which `noteStreamAlive` records.
    let downloadable;
    if (SEGMENT_EXT.test(details.url) || SOFT_SEGMENT_EXT.test(details.url)) {
      // `.ts`/`.m4s`/`.m4v`/`.m4a`/`.aac` are usually segments, but with no
      // playlist sibling they are a whole standalone file and must become a row.
      downloadable = !(await playlistSiblingExists(details.tabId, details.url));
    } else if (isFragmentFilename(details.url)) {
      // An init/segment/chunk `.mp4` (e.g. `init.mp4` from EXT-X-MAP) is only
      // suppressed when a playlist exists beside it; standalone `clip.mp4` is
      // unaffected.
      downloadable = !(await playlistSiblingExists(details.tabId, details.url));
    } else {
      downloadable = isDownloadableCandidate(details.url) || cls.kind === "hls" || cls.kind === "dash";
    }
    if (!downloadable) {
      noteStreamAlive(details.tabId, details.url);
      return;
    }

    const settings = await getSettings();
    const policy = evaluateMediaEndpoint(details.url, {
      contentType,
      hasMediaExtension: TRACKED_EXT.test(details.url),
      evidence: "network-media",
      exceptions: settings.localExceptions || [],
    });
    if (!policy.allowed) return;

    // A response that failed is not a usable source, so it must never *create* a
    // row: a 403/404 answers "this address is dead", not "here is a video". It
    // only demotes a row that already exists (the URL was working earlier and
    // has since expired), which is what the struck-through state is for. Creating
    // rows from failures was exactly the "videos appear before they can be used"
    // the user hit — a dead ad request would sit in the list looking clickable.
    if (status >= 400) {
      markUnavailable(details.tabId, details.url, `HTTP ${status}`).catch(() => {});
      return;
    }

    if (activeProbes.some((p) => p.tabId === details.tabId)) {
      noteProbeStreamRow(details.tabId, details.url).catch(() => {});
    }

    addDetected(details.tabId, {
      url: details.url,
      contentType,
      frameId: details.frameId,
      source: "network",
    }).catch(() => {});
  },
  { urls: ["<all_urls>"], types: OBSERVED_TYPES },
  ["responseHeaders"]
);

/**
 * A media request that failed, or was refused by the server.
 *
 * Without this the panel kept offering a row whose URL was dead — you could
 * click Download on a 404 forever. A failed fetch of a known item marks it
 * `gone` (struck through), and a failed playlist also takes its segment rows
 * with it.
 */
chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    if (details.tabId < 0) return;
    inFlight.delete(details.requestId);
    // A request that already answered (2xx) and was then aborted by the page or
    // by MSE buffering is not a dead URL. Only a request that never produced a
    // good response can prove the address is gone.
    if (completedReqs.has(details.requestId)) {
      completedReqs.delete(details.requestId);
      return;
    }
    if (!TRACKED_EXT.test(details.url) && details.type !== "media") return;
    (async () => {
      const settings = await getSettings();
      const policy = evaluateMediaEndpoint(details.url, {
        hasMediaExtension: TRACKED_EXT.test(details.url),
        evidence: "network-media",
        exceptions: settings.localExceptions || [],
      });
      if (!policy.allowed) return;
      await markUnavailable(details.tabId, details.url, details.error || "network error");
    })().catch(() => {});
  },
  { urls: ["<all_urls>"], types: OBSERVED_TYPES }
);

/**
 * A media response with a failure status (403, 404, 410, …).
 *
 * `onResponseStarted` ignores the status entirely, so an expired link looked
 * exactly like a working one. Here it is the difference between "ready" and
 * "gone".
 */
chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const status = details.statusCode || 0;
    if (status < 400) {
      // A clean completion is also proof of life for the abort guard above.
      rememberCompleted(details.requestId);
      return;
    }
    if (!TRACKED_EXT.test(details.url) && details.type !== "media") return;
    (async () => {
      const settings = await getSettings();
      const policy = evaluateMediaEndpoint(details.url, {
        hasMediaExtension: TRACKED_EXT.test(details.url),
        evidence: "network-media",
        exceptions: settings.localExceptions || [],
      });
      if (!policy.allowed) return;
      await markUnavailable(details.tabId, details.url, `HTTP ${status}`);
    })().catch(() => {});
  },
  { urls: ["<all_urls>"], types: OBSERVED_TYPES },
  ["responseHeaders"]
);

// ---------------------------------------------------------------------------
// Liveness
// ---------------------------------------------------------------------------

/**
 * The moment a segment of a stream is fetched, that stream is demonstrably
 * alive. Used to clear a stale `gone` verdict when a signed URL comes back to
 * life, without promoting the segment to a row.
 */
async function noteStreamAlive(tabId, segmentUrl) {
  return withScanLock(tabId, async () => {
    const scan = await readScan(tabId);
    const base = segmentDir(segmentUrl);
    let touched = false;
    for (const item of scan.items) {
      if (item.status !== "gone") continue;
      if (segmentDir(item.url) !== base) continue;
      item.status = "ready";
      item.note = "";
      touched = true;
    }
    if (touched) await writeScan(tabId, scan);
  });
}

// A 404 can arrive before the DOM scanner creates the row. Never manufacture
// rows from failed requests; keep only a short, tab-local pending verdict.
const earlyFailures = new Map();
async function markUnavailable(tabId, url, reason) {
  return withScanLock(tabId, async () => {
    const scan = await readScan(tabId);
    const normalized = normalizeUrl(url);
    if (reason === "HTTP 404" || reason === "HTTP 410") {
      const failures = earlyFailures.get(tabId) || new Map();
      earlyFailures.set(tabId, failures);
      failures.set(url, { reason, until: Date.now() + 30000 });
      if (failures.size > 64) failures.delete(failures.keys().next().value);
    }
    let touched = false;
    for (const item of scan.items) {
      if (item.status === "gone") continue;
      // Only the exact URL dies — a 404 on one segment must never strike through
      // the playlist (or an unrelated video) sharing its folder.
      if (item.normalized !== normalized) continue;
      item.status = "gone";
      item.note = reason;
      touched = true;
    }
    if (touched) await writeScan(tabId, scan);
  });
}

/**
 * The directory a media URL lives in, plus its playlist stem.
 *
 * HLS/DASH segments sit next to their playlist (`/hls/v0/seg3.ts` beside
 * `/hls/v0/index.m3u8`), so the directory is a good-enough identity for
 * "this segment belongs to that stream".
 */
function segmentDir(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/[^/]*$/, "/");
    return `${u.origin}${path}`;
  } catch {
    return "";
  }
}

function headerValue(headers, name) {
  if (!headers) return "";
  const h = headers.find((x) => x.name.toLowerCase() === name);
  return h ? h.value || "" : "";
}

// ---------------------------------------------------------------------------
// Offscreen document: exactly one, created on demand
// ---------------------------------------------------------------------------

let creating = null;

async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
      });
      return contexts.length > 0;
    } catch {
      /* fall through to the ping probe */
    }
  }
  try {
    const r = await chrome.runtime.sendMessage({ type: "OFFSCREEN_PING" });
    return !!(r && r.ok);
  } catch {
    return false;
  }
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return true;
  if (creating) {
    await creating;
    return hasOffscreen();
  }
  creating = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["BLOBS"],
      justification: "Runs the download engine and creates blob URLs for chrome.downloads.",
    })
    .catch((e) => {
      if (!/already exists|single offscreen/i.test(String(e))) throw e;
    })
    .finally(() => {
      creating = null;
    });
  await creating;
  return hasOffscreen();
}

async function sendToOffscreen(message) {
  await ensureOffscreen();
  let lastErr = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const reply = await chrome.runtime.sendMessage(message);
      if (reply !== undefined) return reply;
      lastErr = new Error("no response from the offscreen document");
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 60 + attempt * 20));
  }
  throw lastErr || new Error("could not reach the downloader");
}

// ---------------------------------------------------------------------------
// Referer / Origin rewriting for hosts that demand them
//
// An MV3 fetch from an extension origin cannot set Referer or Origin. When a
// media host rejects the request for that reason, the only supported fix is a
// declarativeNetRequest *session* rule, scoped to that host and that job and
// removed as soon as the job ends.
// ---------------------------------------------------------------------------

let nextRuleId = 1;

/**
 * Claim a fresh DNR session-rule id.
 *
 * A module counter resets to 1 on every service-worker start, but session rules
 * persist for the whole browser session — so a restarted worker would re-issue
 * an id that already exists, `addRules` would reject the whole batch, the
 * `catch` would swallow it, and the job would then fetch its media with no
 * Referer and fail with a 403. The counter is therefore stored, and it is
 * seeded past any rule we do not own (a leftover from a previous version).
 */
async function claimRuleId() {
  const stored = (await chrome.storage.session.get(DNR_SEQ_KEY))[DNR_SEQ_KEY] || 0;
  let id = Math.max(nextRuleId, stored + 1, 1);
  // Always seed past any rule already present in the session — a restarted
  // service worker starts with nextRuleId=1 and an empty storage counter, while
  // session rules persist for the whole browser session. Checking only when
  // id <= 1 missed the case where an earlier job in this session already pushed
  // the counter past 1 while pre-existing rules sat above it (test: rule 50).
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const maxExisting = rules.reduce((max, r) => Math.max(max, r.id || 0), 0);
    if (id <= maxExisting) id = maxExisting + 1;
  } catch {
    /* getSessionRules unavailable: the stored counter is our best effort */
  }
  nextRuleId = id + 1;
  await chrome.storage.session.set({ [DNR_SEQ_KEY]: id }).catch(() => {});
  return id;
}

async function addRefererRule(job) {
  let origin, host;
  try {
    origin = new URL(job.pageUrl).origin;
    host = new URL(job.url).hostname;
  } catch {
    return null;
  }
  if (!host || origin === "null") return null;

  // One rule per job: a retry must not leave the previous one behind.
  await removeRefererRule(job.id);
  const ruleId = await claimRuleId();
  const rule = {
    id: ruleId,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: origin + "/" },
        { header: "Origin", operation: "set", value: origin },
      ],
    },
    condition: {
      requestDomains: [host],
      resourceTypes: ["xmlhttprequest", "media", "other"],
    },
  };

  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
  } catch (e) {
    console.warn("[magpie] could not add a Referer rule", e);
    return null;
  }
  await chrome.storage.session.set({ [DNR_PREFIX + job.id]: ruleId });
  return ruleId;
}

async function removeRefererRule(jobId) {
  const key = DNR_PREFIX + jobId;
  const extra = key + ":audio";
  const got = await chrome.storage.session.get([key, extra]);
  const ids = [got[key], got[extra]].filter((id) => id != null);
  if (ids.length) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
    } catch {
      /* already gone */
    }
  }
  await chrome.storage.session.remove([key, extra]).catch(() => {});
}

// ---------------------------------------------------------------------------
// Job lifecycle
// ---------------------------------------------------------------------------

/**
 * The reason a live recording is refused, or null when it may start.
 *
 * Only HLS can be recorded live: this records by re-reading the playlist and
 * appending the segments it has not seen yet, and DASH has no MPD tag that
 * plays the same role. Refusing here is the difference between a clear message
 * and a job that has to fail on its own.
 */
function liveRefusal(item) {
  if (item.kind === KIND.HLS) return null;
  if (item.kind === KIND.DASH) {
    return "ضبط زنده برای DASH پشتیبانی نمیشود؛ فقط پخش زندهٔ HLS قابل ضبط است.";
  }
  return "این مورد پخش زنده نیست؛ ضبط زنده فقط برای جریان زندهٔ HLS ممکن است.";
}

function xMaster(items, key) {
  const matches = items.filter(i => i.kind === KIND.HLS && i.status !== "gone" && !i.placeholder && xMediaKey(i.url, true) === key);
  return matches.length === 1 ? matches[0] : null;
}
const missingMaster = "فهرست اصلی این ویدیوی X پیدا نشد؛ صفحه را تازه کن، ویدیو را پخش کن و دوباره امتحان کن.";

// ---------------------------------------------------------------------------
// YouTube: a separate detection and stream-selection system.
// The content script supplies the public page response; the player response
// is fetched on demand with the public visitor context. Only summaries stay in
// storage. Signed media URLs live in memory and are fetched by the worker at
// job start, so expiry never leaves stale credentials in an item or a job.
// ---------------------------------------------------------------------------
const YT_PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const ytCache = new Map(); // videoId -> { meta, visitor, at, expiresAt, summary }
const ytPending = new Map();
const YT_TTL_MS = 15 * 60 * 1000;

function ytItemOf(scan, id) {
  return (scan.items || []).find(i => i && i.youtube && i.youtube.id === id && !i.placeholder) || null;
}

/** Store only non-secret metadata. The player response can be MBs in memory. */
function ytPublicItem(id, summary, pageUrl = "") {
  return {
    url: `https://www.youtube.com/watch?v=${id}`,
    normalized: `youtube:${id}`,
    kind: "youtube",
    id: `yt_${id}`,
    title: summary.title || "YouTube",
    mime: "video/mp4",
    duration: summary.duration || 0,
    videos: summary.video || [],
    audios: summary.audio || [],
    youtube: { id, status: summary.ok ? "ready" : "unsupported", error: summary.error || "", poster: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` },
    sources: ["youtube"],
    status: summary.ok ? "ready" : "unsupported",
    note: summary.ok ? "" : summary.error,
    discoveredAt: Date.now(),
  };
}

async function ytFetchPlayer(id, visitorData = "", tabId = -1) {
  // YouTube refuses the player POST when Origin is chrome-extension://. Ask
  // the YouTube content script to make that same public request in the page's
  // own origin, anonymously (credentials: omit). No login or bot check bypass.
  if (tabId != null && tabId >= 0) {
    try {
      const reply = await Promise.race([
        chrome.tabs.sendMessage(tabId, { type: "YT_FETCH_PLAYER", id, visitor: visitorData }, { frameId: 0 }),
        new Promise((resolve) => setTimeout(() => resolve(null), 18000)),
      ]);
      if (reply?.ok && reply.meta) return reply.meta;
      if (reply?.status === 403) {
        // Cached visitor could have expired; ask the page again without it so
        // the content script gets a fresh public visitor context.
        const retry = await Promise.race([
          chrome.tabs.sendMessage(tabId, { type: "YT_FETCH_PLAYER", id, visitor: "" }, { frameId: 0 }),
          new Promise((resolve) => setTimeout(() => resolve(null), 18000)),
        ]);
        if (retry?.ok && retry.meta) return retry.meta;
        if (retry?.error) throw new Error(retry.error);
      }
      if (reply && reply.error) throw new Error(reply.error);
    } catch (e) {
      // An explicit HTTP refusal from the page is authoritative; only a
      // missing receiver/navigation race may fall through.
      if (String((e && e.message) || e).includes("YouTube player HTTP 403")) throw e;
    }
  }
  // Extension-origin fallback for environments where the standard public JSON
  // request is accepted (e.g. some Chrome builds or non-extension callers).
  const res = await fetch(YT_PLAYER_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0" },
    body: JSON.stringify(youtubePlayerRequest(id, visitorData)),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`YouTube player HTTP ${res.status}`);
  return res.json();
}

async function ytResolve(id, { visitor = "", embedded = null, pageUrl = "", tabId = -1 } = {}) {
  if (!id) return { ok: false, error: "شناسهٔ ویدیوی یوتیوب پیدا نشد." };
  const cached = ytCache.get(id);
  if (cached && cached.summary?.ok && cached.visitor === visitor && Date.now() - cached.at < YT_TTL_MS) return cached;
  if (embedded && embedded.streamingData && (embedded.streamingData.formats || embedded.streamingData.adaptiveFormats)) {
    const summary = youtubeSummary(embedded);
    if (summary.ok) {
      const entry = { meta: embedded, visitor, at: Date.now(), expiresAt: Date.now() + 20 * 60 * 1000, summary };
      ytCache.set(id, entry); ytPending.delete(id); return entry;
    }
  }
  if (ytPending.has(id)) return ytPending.get(id);
  const task = (async () => {
    try {
      let meta = null, summary = { ok: false, error: "" };
      try {
        meta = await ytFetchPlayer(id, visitor, tabId);
        summary = youtubeSummary(meta);
      } catch (e) {
        summary = { ok: false, error: (e && e.message) || String(e) };
        // If the content script got a definitive HTTP answer, do not replace
        // it with an extension-origin retry (YouTube always 403s extension
        // origins). The content script itself retries once with fresh visitor.
        if (tabId != null && tabId >= 0) {
          return { error: summary.error, summary };
        }
      }
      // Without a page receiver (e.g. direct API caller), try a public visitor
      // context once. Never reads cookies or login.
      if (!summary.ok) {
        let freshVisitor = "";
        try {
          const res = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20000), credentials: "omit" });
          if (res.ok) freshVisitor = visitorDataFromHtml(await res.text());
        } catch { /* first error explains */ }
        if (freshVisitor) {
          meta = await ytFetchPlayer(id, freshVisitor, -1);
          summary = youtubeSummary(meta);
          visitor = freshVisitor;
        }
      }
      const entry = { meta, visitor, at: Date.now(), expiresAt: Date.now() + 20 * 60 * 1000, summary };
      if (summary?.ok) ytCache.set(id, entry);
      else ytCache.delete(id);
      return entry;
    } catch (e) {
      return { error: (e && e.message) || String(e), summary: { ok: false, error: (e && e.message) || String(e) } };
    } finally { ytPending.delete(id); }
  })();
  ytPending.set(id, task);
  return task;
}

/** Fetch current metadata for preview listing and job start. No cookies. */
async function ytPlayerForJob(id, visitor = "", tabId = -1) {
  const cached = ytCache.get(id);
  if (cached && cached.meta && (!visitor || cached.visitor === visitor) && Date.now() < cached.expiresAt - 60 * 1000) return cached;
  const fresh = await ytResolve(id, { visitor, tabId });
  if (!fresh || !fresh.meta) throw new Error(fresh?.error || fresh?.summary?.error || "دریافت اطلاعات ویدیوی یوتیوب ممکن نشد.");
  if (!fresh.summary?.ok) throw new Error(fresh.summary?.error || "این ویدیوی یوتیوب قابل دانلود نیست.");
  return fresh;
}

/** Called on YouTube watch pages by the content script. Idempotent per tab/id. */
async function ytDetect(tabId, msg) {
  const id = String(msg.id || youtubeId(msg.pageUrl || ""));
  if (!id) return null;
  const embedded = msg.player || extractPlayerResponse(msg.html) || null;
  const visitor = str(msg.visitor);
  let entry = ytCache.get(id);
  if (!entry || entry.visitor !== visitor || Date.now() - entry.at >= YT_TTL_MS) {
    // Store a ready row immediately if embedded data has a playable summary;
    // otherwise put a resolving row and update it when the public player answer arrives.
    const embeddedSummary = embedded?.streamingData?.formats?.length || embedded?.streamingData?.adaptiveFormats?.length ? youtubeSummary(embedded) : null;
    const initial = embeddedSummary?.ok ? embeddedSummary : null;
    const added = await addDetected(tabId, {
      ...ytPublicItem(id, initial || { ok: true, title: msg.title || "YouTube", duration: msg.duration || 0, video: [], audio: [] }),
      source: "youtube", pageUrl: msg.pageUrl || "", poster: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    });
    if (added) {
      entry = await ytResolve(id, { visitor, embedded, pageUrl: msg.pageUrl || "", tabId });
    }
  }
  if (!entry) entry = await ytResolve(id, { visitor, embedded, pageUrl: msg.pageUrl || "", tabId });
  if (msg.pageUrl) {
    // Detection is tied to the page's own URL; never add stale rows to a tab
    // that navigated to a different video in the meantime.
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.url && youtubeId(tab.url) !== id) return null;
    } catch { return null; }
  }
  await addDetected(tabId, {
    ...ytPublicItem(id, entry.summary || { ok: false, error: entry.error || "ویدیوی یوتیوب در دسترس نیست." }, msg.pageUrl || ""),
    source: "youtube", pageUrl: msg.pageUrl || "",
  });
  return ytItemOf(await readScan(tabId), id);
}

// Clear the old YouTube rows when a tab navigates. On any other site they are stale.
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== "loading" || !tab) return;
  const id = youtubeId(tab.url || "");
  await withScanLock(tabId, async () => {
    const scan = await readScan(tabId);
    const kept = (scan.items || []).filter(i => !i.youtube || (id && i.youtube.id === id));
    if (kept.length !== (scan.items || []).length) {
      scan.items = kept;
      await writeScan(tabId, scan);
    }
  });
});


async function startYoutubeJob({ tabId, item, variant, fresh }) {
  const id = item.youtube?.id || youtubeId(item.url);
  if (!id) return { ok: false, error: "شناسهٔ ویدیوی یوتیوب پیدا نشد." };
  if (!/^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(String(item.url || ""))) return { ok: false, error: "این نشانی یوتیوب پشتیبانی نمی‌شود." };
  const summary = fresh.summary;
  if (!summary?.ok) return { ok: false, error: summary?.error || "این ویدیوی یوتیوب قابل دانلود نیست." };
  const chosen = variant && variant.height ? { height: Number(variant.height), itag: Number(variant.itag) || null } : null;
  const has = chosen ? summary.video.some(v => v.height === chosen.height && (!chosen.itag || Number(v.itag) === chosen.itag)) : true;
  if (!has) return { ok: false, error: "کیفیت انتخاب‌شده در فهرست این ویدیو نیست؛ پنل را تازه کن." };
  let tracks;
  try { tracks = pickYoutubeTracks(fresh.meta, chosen); }
  catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  if (!tracks.video.url || !tracks.audio.url) return { ok: false, error: "نشانی مستقیم این ویدیو در پاسخ یوتیوب نبود؛ دوباره تلاش کن." };
  const settings = await getSettings();
  const job = createJob({ itemId: item.id || `yt_${id}`, tabId, pageUrl: item.pageUrl || fresh.meta?.microformat?.playerMicroformatRenderer?.webpage_url || item.url, url: item.url, kind: "youtube", title: summary.title, variant: { height: tracks.height, itag: Number(tracks.video.itag), uri: youtubeVariantUri(tracks.video.itag, tracks.height), width: Number(tracks.video.width) || 0, mime: "video/mp4" } });
  job.youtube = { id, mode: "adaptive", visitor: fresh.visitor, height: tracks.height, itag: Number(tracks.video.itag), videoSize: Number(tracks.video.contentLength) || 0, audioSize: Number(tracks.audio.contentLength) || 0 };
  job.concurrency = settings.concurrency;
  // Signed URLs stay in memory only; a retry asks for fresh public metadata.
  await saveJob(job);
  broadcast({ type: "JOB_UPDATED", job });
  // googlevideo is a separate host and can reject an extension Origin with
  // 403; attach YouTube's own Referer/Origin for this job's media domains.
  await addRefererRule({ ...job, pageUrl: "https://www.youtube.com/", url: tracks.video.url }).catch(() => null);
  let audioRule = null;
  try {
    const { hostname: vh } = new URL(tracks.video.url);
    const { hostname: ah } = new URL(tracks.audio.url);
    if (ah !== vh) {
      audioRule = await claimRuleId();
      await chrome.declarativeNetRequest.updateSessionRules({ addRules: [{
        id: audioRule, priority: 1,
        action: { type: "modifyHeaders", requestHeaders: [
          { header: "Referer", operation: "set", value: "https://www.youtube.com/" },
          { header: "Origin", operation: "set", value: "https://www.youtube.com" },
        ] },
        condition: { requestDomains: [ah], resourceTypes: ["xmlhttprequest", "media", "other"] },
      }] }).catch(() => {});
      if (audioRule) await chrome.storage.session.set({ [DNR_PREFIX + job.id + ":audio"]: audioRule }).catch(() => {});
    }
  } catch { /* one rule already covers most requests */ }
  const toSend = { ...job, youtube: { ...job.youtube, videoUrl: tracks.video.url, audioUrl: tracks.audio.url } };
  const reply = await startOffscreenJob(toSend);
  if (reply && reply.ok === false) {
    await failStart(job.id, { code: ERROR.NETWORK, message: reply.reason || "the downloader refused the job" }, reply.reason || "the downloader refused the job");
  }
  return (await listJobs())[job.id] || job;
}

async function startJob({ tabId, item, variant, mode, overlayResolved = false }) {
  // YouTube downloads both tracks through the dedicated public-metadata path.
  if (item && (item.kind === "youtube" || item.youtube)) {
    const id = item.youtube?.id || youtubeId(item.url);
    if (!id) return { ok: false, error: "شناسهٔ ویدیوی یوتیوب پیدا نشد." };
    let entry = ytCache.get(id);
    if (!entry || !entry.summary?.ok || !entry.meta) {
      try { entry = await ytPlayerForJob(id, "", tabId); }
      catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
    }
    return await startYoutubeJob({ tabId, item, variant, fresh: entry });
  }
  const piece = xMediaKey(item?.url);
  if (piece) {
    item = xMaster((await readScan(tabId)).items, piece);
    if (!item) return { ok: false, error: missingMaster };
    variant = null;
  }
  const settings = await getSettings();
  if (item && item.url) {
    const verdict = evaluateMediaEndpoint(item.url, {
      contentType: item.contentType || item.mime || "",
      hasMediaExtension: TRACKED_EXT.test(item.url),
      evidence: item.source === "overlay" ? "overlay" : "dom-media",
      exceptions: settings.localExceptions || [],
    });
    if (!verdict.allowed) {
      return { ok: false, error: "این نشانی محلی/media معتبر نیست یا سرویس VPN/پراکسی است" };
    }
  }

  // A panel click on a row that is really an audio rendition (or an element
  // that exposed one before the scan retired it) must never start an audio-only
  // job when the full video playlist is in the same tab: switch to its parent.
  if (!overlayResolved && item && item.url && (item.audioRendition || isAudioRenditionUrl(item.url)) && tabId != null && tabId >= 0) {
    try {
      const scan = await readScan(tabId);
      const parent = findVideoParentItem(scan.items || [], item.url);
      if (parent) item = parent;
    } catch {
      /* fall through with the original item */
    }
  }

  // Never start a partial/fragment or local control-plane source as a job.
  if (item && item.url) {
    const all = markFragmentRows((await readScan(tabId).catch(() => ({ items: [] }))).items || []);
    const known = all.find((i) => normalizeUrl(i.url) === normalizeUrl(item.url));
    if (known && known.fragment && known.status !== "ready") {
      return { ok: false, error: "این نشانی یک قطعهٔ ویدیو است، نه فایل کامل" };
    }
  }

  const live = mode === "live";
  if (live) {
    const refusal = liveRefusal(item);
    if (refusal) return { ok: false, error: refusal };
  }

  const job = createJob({
    itemId: item.id,
    tabId,
    pageUrl: item.pageUrl,
    url: item.url,
    kind: live ? "live" : item.kind,
    title: item.title,
    variant: variant || null,
  });
  job.concurrency = settings.concurrency;
  // createJob only copies the fields the state machine knows about; the
  // recording caps are ours to place. They ride on the job so a service-worker
  // restart cannot lose them.
  job.liveMaxSec = settings.liveMaxSec;
  job.liveMaxBytes = settings.liveMaxBytes;
  job.pollIntervalMs = settings.pollIntervalMs;

  await saveJob(job);
  broadcast({ type: "JOB_UPDATED", job });

  // Many CDNs require Referer/Origin on playlist and segment fetches. The rule
  // used to be added only when an expired URL was rescued after a 403 — so a
  // fresh download on a Referer-guarded host started without headers, failed,
  // and paid a full re-detect round trip first. Arm it up front.
  if (job.url && job.pageUrl && job.kind !== "youtube") {
    await addRefererRule(job).catch(() => null);
  }

  try {
    const reply = await startOffscreenJob(job);
    if (reply && reply.ok === false) {
      await failStart(job.id, { code: ERROR.NETWORK, message: `the downloader refused the job: ${reply.reason || "unknown"}` }, `the downloader refused the job: ${reply.reason || "unknown"}`);
    }
  } catch (e) {
    await failStart(job.id, { code: ERROR.NETWORK, message: `could not reach the downloader: ${e}` }, `could not reach the downloader: ${e}`);
  }
  return (await listJobs())[job.id];
}

/** Exact-URL match of a detected source, tried in the caller's preference order. */
function pickNonBlobTarget(items, candidateUrls) {
  const wanted = (Array.isArray(candidateUrls) ? candidateUrls : [])
    .map((u) => str(u).trim())
    .filter(Boolean);
  for (const url of wanted) {
    const norm = normalizeUrl(url);
    const hit = items.find((i) => i && !i.placeholder && (i.url === url || (norm && i.normalized === norm)));
    if (hit) return hit;
  }
  return null;
}

/**
 * Stable per-element download targets for blob: players.
 *
 * A `blob:` src is a page-local handle that identifies nothing outside the
 * element, so the overlay sends a stable `blobKey` (media id from the poster
 * or data-* attributes, or a per-element id it stamps, plus the blob URL
 * itself). Resolved mappings are remembered both in memory and in session
 * storage, so an MV3 service-worker eviction cannot turn the next click on
 * the same element back into a guess.
 */
const TARGETS_KEY = "overlayTargets";
const targetBlobUrls = new Map(); // `${tabId}:${frameId}:${handle}` -> { url, at }
const activeProbes = []; // { tabId, dirs: Set<string> } — play probes in flight
let targetBlobsHydrated = null;

async function hydrateTargetBlobs() {
  if (!targetBlobsHydrated) {
    targetBlobsHydrated = chrome.storage.session
      .get(TARGETS_KEY)
      .then(({ [TARGETS_KEY]: saved }) => {
        if (!saved || typeof saved !== "object") return;
        for (const [k, v] of Object.entries(saved)) {
          if (v && v.url && !targetBlobUrls.has(k)) targetBlobUrls.set(k, v);
        }
      })
      .catch(() => {});
  }
  return targetBlobsHydrated;
}

const targetKey = (tabId, frameId, handle) => `${tabId}:${frameId}:${handle}`;

function bindTargetBlob(tabId, frameId, handle, url) {
  if (!handle || !url) return;
  const k = targetKey(tabId, frameId, handle);
  targetBlobUrls.delete(k); // keep the newest at the tail
  targetBlobUrls.set(k, { url, at: Date.now() });
  while (targetBlobUrls.size > 400) {
    const first = targetBlobUrls.keys().next().value;
    if (first) targetBlobUrls.delete(first);
  }
  const obj = {};
  for (const [key, val] of targetBlobUrls) obj[key] = val;
  chrome.storage.session.set({ [TARGETS_KEY]: obj }).catch(() => {});
}

/** Bind every handle the overlay sent (blobKey, blob URL and opaque element id). */
function bindElementHandles(tabId, frameId, msg, url) {
  for (const handle of [msg.blobKey, msg.blobSrc, msg.elId]) {
    if (handle) bindTargetBlob(tabId, frameId, handle, url);
  }
}

/**
 * Remember the binding on the tab's scan row too, so it lives and dies with
 * the tab's scan instead of only with the service worker's memory.
 */
async function saveScanTarget(tabId, frameId, handles, url) {
  const list = (Array.isArray(handles) ? handles : [handles]).filter(Boolean);
  if (!list.length || !url || tabId == null || tabId < 0) return;
  try {
    await withScanLock(tabId, async () => {
      const scan = await readScan(tabId);
      const targets = { ...(scan.targets || {}) };
      for (const handle of list) {
        targets[targetKey(tabId, frameId, handle)] = { url, at: Date.now() };
      }
      const keys = Object.keys(targets);
      if (keys.length > 120) {
        keys.sort((a, b) => targets[a].at - targets[b].at);
        for (const old of keys.slice(0, keys.length - 120)) delete targets[old];
      }
      scan.targets = targets;
      await writeScan(tabId, scan);
    });
  } catch {
    /* best-effort */
  }
}

/**
 * Per-item identifier tokens only — never generic page chrome.
 *
 * The old implementation collected every long token from the whole page URL
 * (including a social post's own id or query params that every video link
 * shares) and from the page title, so one unrelated digit run matched every
 * stream in the tab. Here a token is either a numeric media id (8+ digits) or
 * a digit-bearing path segment / query value of a *media* URL or the poster.
 * A full page URL is NOT tokenised; only the element's own identifier fields
 * are passed in by the caller.
 */
function itemTokensOf(raw) {
  const out = new Set();
  const s = str(raw).trim();
  if (!s) return out;
  let u = null;
  try {
    u = new URL(s);
  } catch {
    // Not a URL: a bare key or label. Long numeric ids still count.
    for (const m of s.matchAll(/(\d{8,})/g)) out.add(m[1]);
    return out;
  }
  for (const m of s.matchAll(/(\d{8,})/g)) out.add(m[1]);
  for (const part of u.pathname.split("/")) {
    if (!part || part.length < 8) continue;
    const clean = part.replace(/\.[A-Za-z0-9]{1,6}$/, "");
    if (clean.length >= 8 && /\d/.test(clean) && /^[A-Za-z0-9_-]+$/.test(clean)) out.add(clean);
  }
  for (const [, value] of u.searchParams) {
    const v = str(value).trim();
    if (v.length >= 8 && /\d/.test(v) && /^[A-Za-z0-9_-]+$/.test(v)) out.add(v);
  }
  return out;
}

/** All identifier tokens a scan row carries, from its URL, poster and id. */
function rowTokensOf(item) {
  const out = new Set();
  if (item.posterId) out.add(String(item.posterId));
  for (const t of itemTokensOf(item.url)) out.add(t);
  for (const t of itemTokensOf(item.poster)) out.add(t);
  return out;
}

/** Is a row usable as a one-click download target (not audio, not a segment)? */
function usableTargetRow(i) {
  if (!i || i.placeholder || !i.url || /^blob:/i.test(i.url)) return false;
  if (i.kind === "unresolved") return false;
  if (i.audioOnly || i.audioRendition) return false;
  if (isAudioOnlyExt(extOf(i.url))) return false;
  if (isAudioRenditionUrl(i.url)) return false;
  if (/^audio\//i.test(String(i.contentType || i.mime || ""))) return false;
  // A bare fMP4/TS/DASH fragment — e.g. `seg0.m4s` or `init.mp4` — is a piece
  // of a video, never a downloadable target. Downloading one produces a file
  // with no moov (VERIFY_FAILED: no moov box). Suppress it when its filename
  // says fragment/init/segment/chunk, or a playlist exists in its folder.
  if (i.fragment || xMediaKey(i.url) || isFragmentFilename(i.url)) return false;
  if ((SEGMENT_EXT.test(i.url) || SOFT_SEGMENT_EXT.test(i.url)) && scanFragmentSibling(i)) return false;
  return true;
}

/** Does the scan row's folder hold a playlist (or another fragment marker)? */
function scanFragmentSibling(item) {
  if (!item || !item.url) return false;
  const dir = segmentDir(item.url);
  if (!dir) return false;
  const parent = parentDir(dir);
  const seen = item._scanItems || null;
  if (!Array.isArray(seen)) return false;
  const matches = (u) => {
    const d = segmentDir(u);
    return d === dir || (parent && d === parent);
  };
  return seen.some((other) => other && other !== item && other.url && !other.placeholder && PLAYLIST_RE.test(other.url) && matches(other.url));
}

/**
 * Do two URLs belong to the same stream group?
 *
 * Same URL always does. A master playlist and a variant/rendition living in a
 * nested directory under it do. Two sibling playlists (`a.m3u8` and `b.m3u8` in
 * one folder) are DIFFERENT videos — treating a shared folder as identity was
 * exactly how a feed's two posts in the same CDN bucket got confused.
 */
function sameStreamGroup(a, b) {
  if (!a || !b) return false;
  if (a === b || normalizeUrl(a) === normalizeUrl(b)) return true;
  const da = segmentDir(a);
  const db = segmentDir(b);
  if (!da || !db || da === db) return false;
  if (PLAYLIST_RE.test(a) && db.startsWith(da)) return true;
  if (PLAYLIST_RE.test(b) && da.startsWith(db)) return true;
  // One level up: `/x/master.m3u8` beside `/v0/index.m3u8` is a common shape
  // only when the playlist path itself is the parent directory's root file.
  const pa = parentDir(da);
  const pb = parentDir(db);
  if (PLAYLIST_RE.test(a) && pb && pb === da) return true;
  if (PLAYLIST_RE.test(b) && pa && pa === db) return true;
  return false;
}

/**
 * Rank the scan rows that belong to the clicked `blob:` element by evidence
 * specificity. Returns `[]` when nothing proves this element owns a row — the
 * caller then probes the player once rather than picking across the tab.
 *
 * Tiers, strongest first:
 *   1. exact URL the element exposed (`currentSrc` / `<source>`);
 *   2. a media URL from this element's own recent playback (Resource Timing
 *      entries captured around `play` by the overlay) matching a row exactly;
 *   3. a remembered binding for this element (or its exact blob URL);
 *   4. a media id shared with the row (poster, data attributes or blobKey vs URL/poster);
 *   5. the element's own label equal to the row's title (never page title);
 *   6. a live probe target supplied by the caller (`probeUrls`);
 *   7. same sub-frame when the element lives in a frame.
 */
function markFragmentRows(items) {
  const list = Array.isArray(items) ? items : [];
  for (const it of list) if (it && typeof it === "object") it._scanItems = list;
  return list;
}

function rankBlobTargets(items, { msg, frameId, bindings, scan }) {
  const real = markFragmentRows(items).filter(usableTargetRow);
  if (!real.length) return [];

  const byUrl = (url) => {
    if (!url) return [];
    const key = xMediaKey(url);
    if (key) {
      const master = xMaster(real, key);
      return master ? [master] : [];
    }
    const norm = normalizeUrl(url);
    return real.filter((i) => i.url === url || (norm && i.normalized === norm));
  };
  const byBinding = (bind) => {
    if (!bind || !bind.url) return [];
    const norm = normalizeUrl(bind.url);
    const hit = real.filter((i) => {
      if (i.url === bind.url || (norm && i.normalized === norm)) return true;
      return sameStreamGroup(i.url, bind.url);
    });
    return hit.length ? hit : [];
  };

  // 1. Exact non-blob URLs the element itself exposed.
  const directUrls = [msg.src, ...(Array.isArray(msg.sources) ? msg.sources : [])]
    .map((u) => str(u).trim())
    .filter((u) => u && !/^(blob:|data:)/i.test(u));
  for (const url of directUrls) {
    const hit = byUrl(url);
    if (hit.length) return hit;
  }

  // 2. Recent media resources around this element's playback. `msg.recent` is
  //    newest-first (the overlay reads performance entries); the first one
  //    the scan knows is the stream this player was just pulling.
  const recent = (Array.isArray(msg.recent) ? msg.recent : []).map((u) => str(u).trim()).filter(Boolean);
  for (const url of recent) {
    const hit = byUrl(url);
    if (hit.length) return hit;
  }

  // 3. Remembered bindings: element handles, then the exact blob URL.
  if (bindings) {
    for (const handle of [msg.blobKey, msg.blobSrc, msg.elId]) {
      if (!handle) continue;
      const hit = byBinding(bindings[targetKey(msg.tabId, frameId, handle)]);
      if (hit.length) return hit;
      if (scan && scan.targets) {
        const hit2 = byBinding(scan.targets[targetKey(msg.tabId, frameId, handle)]);
        if (hit2.length) return hit2;
      }
    }
    const blobSrc = str(msg.blobSrc);
    if (blobSrc) {
      for (const [k, v] of Object.entries(bindings)) {
        if (str(k).startsWith(`${msg.tabId}:`) && str(k).endsWith(`:${blobSrc}`)) {
          const hit = byBinding(v);
          if (hit.length) return hit;
        }
      }
    }
  }

  // 4. Media-id tokens carried by THIS element (poster, data attrs, blob URL).
  const tokens = new Set();
  for (const src of [msg.blobKey, msg.poster, msg.src, msg.blobSrc]) {
    for (const t of itemTokensOf(src)) tokens.add(t);
  }
  const blobKey = str(msg.blobKey);
  if (blobKey && blobKey.length >= 5 && !/^el-[a-z0-9]+$/.test(blobKey)) tokens.add(blobKey);
  if (tokens.size) {
    const strong = real.filter((i) => {
      const rowToks = rowTokensOf(i);
      for (const t of tokens) {
        if (rowToks.has(t)) return true;
        const key = t.toLowerCase();
        if (key.length >= 6) {
          if (String(i.url || "").toLowerCase().includes(key) || String(i.poster || "").toLowerCase().includes(key)) return true;
        }
      }
      return false;
    });
    if (strong.length) {
      // Two DIFFERENT streams sharing a random number on the page is not
      // identity evidence unless one is the row's own posterId or they all
      // live in one playlist folder (master + child variant).
      const explicit = strong.some((i) => tokens.has(i.posterId));
      const dirs = new Set(strong.map((i) => segmentDir(i.url)));
      if (explicit || dirs.size <= 1 || strong.length === 1) return strong;
    }
  }

  // 5. The element's own label against the row's title. Never the page title:
  //    every row on a feed shares it, so it identifies nothing.
  const ownTitle = str(msg.itemTitle).trim().toLowerCase();
  if (ownTitle && ownTitle.length >= 2 && ownTitle !== str(msg.title).trim().toLowerCase()) {
    const byOwn = real.filter((i) => {
      const t = str(i.title).trim().toLowerCase();
      if (!t) return false;
      if (t === ownTitle) return true;
      return t.replace(/\.[a-z0-9]{1,5}$/, "") === ownTitle;
    });
    if (byOwn.length) return byOwn;
  }

  // 6. Playback state from the live element (`msg.play`).
  const state = msg.play && typeof msg.play === "object" ? msg.play : null;
  if (state) {
    if (state.playlistUrl) {
      const hit = byUrl(state.playlistUrl);
      if (hit.length) return hit;
    }
    const cur = Number(state.currentTime);
    const dur = Number(state.duration);
    if (Number.isFinite(cur) && Number.isFinite(dur) && dur > 0.4) {
      const timeMatches = real.filter((i) => {
        if (i.playStart == null || !i.lastPlayedAt) return false;
        const elapsed = (Date.now() - i.lastPlayedAt) / 1000;
        if (elapsed > 600) return false; // stale
        const expected = Number(i.playStart) + (cur >= 1 ? cur - 1 : 0);
        const within = 1.2 + cur * 0.08;
        if (cur >= 1 && Math.abs(expected - cur) > within) return false;
        if (num(i.duration) > 0 && Math.abs(num(i.duration) - dur) > Math.max(3, dur * 0.25)) return false;
        return true;
      });
      if (timeMatches.length === 1) return timeMatches;
      if (timeMatches.length > 1) {
        const byDur = timeMatches.filter((i) => num(i.duration) > 0 && Math.abs(num(i.duration) - dur) <= 1.5);
        if (byDur.length) return byDur;
      }
    }
  }

  // 7. Rows returned by a play probe (supplied by overlayDownload).
  if (Array.isArray(msg.probeUrls) && msg.probeUrls.length) {
    const hit = real.filter((i) => msg.probeUrls.some((u) => sameStreamGroup(u, i.url) || u === i.url));
    if (hit.length) return hit;
  }

  // 8. Same sub-frame (the tab may also hold a top-frame player).
  if (typeof frameId === "number" && frameId > 0) {
    const byFrame = real.filter((i) => i.frameId === frameId);
    if (byFrame.length) return byFrame;
  }
  return [];
}

/**
 * Ask the page to briefly play the clicked element so its stream is fetched.
 * Resolves with the overlay's answer, or null when no content script answers.
 */
function probePlayInTab(tabId, blobKey) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      const p = chrome.tabs.sendMessage(tabId, { type: "PROBE_PLAY", blobKey });
      if (p && typeof p.then === "function") {
        p.then((r) => finish(r), () => finish(null));
      } else {
        finish(null);
      }
    } catch {
      finish(null);
    }
    setTimeout(() => finish(null), 1800);
  });
}

// Request traffic seen while a probe is running, by tab: lets the resolver
// recognise a stream even when its row was already in the scan (so it is not
// in the "new rows" difference). Segment dirs are enough to identify a group.
function noteProbeTraffic(tabId, url) {
  if (!activeProbes.length) return;
  const dir = segmentDir(url);
  if (!dir) return;
  for (const probe of activeProbes) if (probe.tabId === tabId) probe.dirs.add(dir);
}

/** Mark a row as observed alive during a play probe (time-tier evidence). */
async function noteProbeStreamRow(tabId, url) {
  if (!activeProbes.some((p) => p.tabId === tabId)) return;
  try {
    await withScanLock(tabId, async () => {
      const scan = await readScan(tabId);
      const norm = normalizeUrl(url);
      const hit = (scan.items || []).find((i) => i && !i.placeholder && (i.url === url || i.normalized === norm));
      if (!hit) return;
      hit.lastPlayedAt = Date.now();
      if (hit.playStart == null) hit.playStart = 0;
      await writeScan(tabId, scan);
    });
  } catch {
    /* advisory */
  }
}

/**
 * Resolve rows for the clicked element when evidence ranking found none:
 * try a short play probe, then accept the tab-wide pool ONLY when the tab
 * holds a single stream group (a single-player page where guessing cannot
 * pick the wrong video). Otherwise refuse with a clear message instead of
 * downloading a random neighbour.
 */
async function resolveBlobTarget(tabId, frameId, msg) {
  const scan = await readScan(tabId);
  const bindings = { ...(scan.targets || {}) };
  for (const [k, v] of targetBlobUrls) bindings[k] = v;

  let scoped = rankBlobTargets(scan.items || [], { msg: { ...msg, tabId }, frameId, bindings, scan });
  if (scoped.length) return { scoped, probed: false };

  // Probe the clicked player once: play it briefly and see which stream's
  // requests appear.
  const probe = { tabId, dirs: new Set() };
  activeProbes.push(probe);
  try {
    const before = new Set((scan.items || []).filter((i) => i.url).map((i) => i.url));
    const started = await probePlayInTab(tabId, str(msg.blobKey));
    if (started && started.ok) {
      await new Promise((r) => setTimeout(r, started.playing ? 1400 : 500));
      const fresh = await readScan(tabId);
      const freshItems = fresh.items || [];
      const probeUrls = freshItems
        .filter((i) => i && !i.placeholder && i.url && !before.has(i.url))
        .map((i) => i.url);
      const hits = freshItems.filter(
        (i) => i && !i.placeholder && i.url && probe.dirs.size && probe.dirs.has(segmentDir(i.url))
      );
      const probedRank = rankBlobTargets(freshItems, {
        msg: { ...msg, tabId, probeUrls },
        frameId,
        bindings: { ...bindings, ...(fresh.targets || {}) },
        scan: fresh,
      });
      // A row already in the scan whose directory just got traffic is this
      // player's stream, even though it is not "new".
      const merged = probedRank.length
        ? probedRank
        : hits.length
          ? hits
          : rankBlobTargets(freshItems, { msg: { ...msg, tabId, probeUrls: hits.map((i) => i.url) }, frameId, bindings, scan: fresh });
      if (merged.length) {
        const best = pickBestOverlayRow(merged);
        if (best) {
          bindElementHandles(tabId, frameId, msg, best.url);
          await saveScanTarget(tabId, frameId, [msg.blobKey, msg.blobSrc, msg.elId], best.url);
        }
        return { scoped: merged, probed: true };
      }
    }
  } catch {
    /* probe is advisory */
  } finally {
    const at = activeProbes.indexOf(probe);
    if (at >= 0) activeProbes.splice(at, 1);
  }

  // Last resort: only a tab that genuinely holds ONE stream is unambiguous.
  const usable = markFragmentRows(scan.items || []).filter(usableTargetRow);
  if (usable.length) {
    const allSameGroup = usable.every((i) => sameStreamGroup(usable[0].url, i.url));
    if (allSameGroup) return { scoped: usable, probed: true, singleGroup: true };
  }

  return { scoped: [], probed: true, ambiguous: true };
}

/** Shared long numeric media id (Twitter's amplify_video id, etc.). */
function sharedMediaId(a, b) {
  const ia = String(a || "").match(/\d{8,}/g) || [];
  for (const t of ia) if (String(b || "").includes(t)) return true;
  return false;
}

/**
 * Given an audio-rendition playlist (e.g. X's `/pl/mp4a/128000/x.m3u8`), find
 * the full video playlist it belongs to in the same tab's scan: a non-audio
 * HLS row sharing its media id and living one directory above (X puts audio
 * under `/pl/mp4a/...` and the master at `/pl/<hash>.m3u8`). Returns null when
 * there is genuinely only an audio stream on the page.
 */
function findVideoParentItem(items, audioUrl) {
  if (!audioUrl) return null;
  const dir = segmentDir(audioUrl);
  const candidates = (items || []).filter((i) => {
    if (!i || i.placeholder || !i.url || i.url === audioUrl) return false;
    if (i.kind !== KIND.HLS) return false;
    if (i.audioOnly || i.audioRendition || isAudioRenditionUrl(i.url)) return false;
    return true;
  });
  const byId = candidates.filter((i) => sharedMediaId(audioUrl, i.url));
  const pool = byId.length
    ? byId
    : candidates.filter((i) => {
        const d = segmentDir(i.url);
        return d && dir && dir.startsWith(d) && d !== dir;
      });
  if (!pool.length) return null;
  // Prefer the master-like playlist (a shallower directory), then the newest.
  return [...pool].sort((a, b) => {
    const da = segmentDir(a.url).length;
    const db = segmentDir(b.url).length;
    if (da !== db) return da - db;
    return (b.discoveredAt || 0) - (a.discoveredAt || 0);
  })[0];
}

/** Best row within a matched group: master HLS first, then newest. */
function pickBestOverlayRow(rows) {
  return pickOverlayRow(rows, masterishUrls);
}

/**
 * The URL the on-page Download button should use, resolved from whatever the
 * page can tell us. A non-blob source resolves directly; a `blob:` (MSE)
 * source is matched to a scan row by element-specific evidence and, when
 * needed, a one-shot play probe — never by blindly taking the newest row.
 */
async function overlayDownload(senderTab, msg, frameId) {
  const tabId = senderTab != null && senderTab >= 0 ? senderTab : msg.tabId;
  if (tabId == null || tabId < 0) return { ok: false, error: "no tab" };
  await hydrateTargetBlobs();

  const src = str(msg.src);
  const isBlob = !src || /^blob:/i.test(src) || /^data:/i.test(src);
  const handles = [msg.blobKey, msg.blobSrc, msg.elId].filter(Boolean);

  async function launch(target) {
    let selection = { item: target, live: false, variant: null };
    if (target.kind === KIND.HLS) {
      const scan = await readScan(tabId);
      const candidates = markFragmentRows(scan.items || []).filter(usableTargetRow);
      const settings = await getSettings();
      const inspected = new Set();
      selection = await resolveOverlayHls(target, candidates, masterishUrls, async (url) => {
        const row = url === target.url ? target : candidates.find(i => i.url === url);
        if (!evaluateMediaEndpoint(url, {
          contentType: row.contentType || row.mime || "",
          hasMediaExtension: TRACKED_EXT.test(url),
          evidence: row.source === "overlay" ? "overlay" : "dom-media",
          exceptions: settings.localExceptions || [],
        }).allowed) return null;
        let timer;
        try {
          const info = await Promise.race([
            sendToOffscreen({ type: "OFFSCREEN_LIST_VARIANTS", url }),
            new Promise((resolve) => { timer = setTimeout(() => resolve(null), 3000); }),
          ]);
          if (info?.ok && info.type) inspected.add(url);
          if (info?.ok && info.type === "master") masterishUrls.add(url);
          return info;
        } finally {
          clearTimeout(timer);
        }
      });
      // On inspection failure retain the single matching media-ID fallback
      // for demuxed audio. Never override a manifest that excluded the child.
      if (selection.item === target && (target.audioRendition || isAudioRenditionUrl(target.url))) {
        const matches = candidates.filter(i => sharedMediaId(target.url, i.url));
        if (matches.length === 1 && !inspected.has(matches[0].url)) selection.item = matches[0];
      }
    }
    const { item, live, variant } = selection;
    bindElementHandles(tabId, frameId, msg, item.url);
    await saveScanTarget(tabId, frameId, handles, item.url);
    const job = await startJob({ tabId, item, variant, overlayResolved: true, mode: live ? "live" : "download" });
    return job && job.ok === false ? job : { ok: true, jobId: job && job.id, live };
  }

  if (!isBlob) {
    const all = markFragmentRows((await readScan(tabId)).items || []);
    const key = xMediaKey(src);
    if (key) {
      const master = xMaster(all, key);
      return master ? launch(master) : { ok: false, error: missingMaster };
    }
    const known = pickNonBlobTarget(all, [src, ...(Array.isArray(msg.sources) ? msg.sources : [])]);
    const audioKnown = !!(known && known.url && (known.audioRendition || isAudioRenditionUrl(known.url)));
    if (audioKnown) {
      // Inspect the actual rendition before switching to a parent playlist.
      if (!known.placeholder) {
        return launch(known);
      }
    }
    const fragmentSrc = !known && isFragmentFilename(src);
    if ((known && known.url && !known.placeholder && !usableTargetRow(known)) || fragmentSrc) {
      // The element points at a fragment/init/segment or audio track: resolve
      // to the complete video in the same folder (a playlist) instead of
      // starting a job on a piece that can only fail verification.
      const resolved = await resolveBlobTarget(tabId, frameId, { ...msg, src: "", sources: [] });
      const pool = markFragmentRows(resolved.scoped).filter(usableTargetRow);
      if (pool.length) {
        const best = pickBestOverlayRow(pool);
        if (best) {
          return launch(best);
        }
      }
      return { ok: false, error: "این نشانی یک قطعهٔ ویدیو است، نه فایل کامل؛ از پنل خودِ پلی‌لیست را دانلود کن" };
    }
    if (known && known.url && !known.placeholder) {
      return launch(known);
    }
    const item = await addDetected(tabId, {
      url: src,
      poster: msg.poster || "",
      duration: num(msg.duration),
      itemTitle: msg.itemTitle || msg.title || "",
      pageTitle: msg.title || "",
      pageUrl: msg.pageUrl || (senderTab && senderTab.url) || "",
      frameId,
      source: "overlay",
    });
    if (!item) return { ok: false, error: "نشانی قابل دانلودی پیدا نشد" };
    if (item.placeholder || !item.url) return { ok: false, error: "این ویدیو نشانی قابل دانلود ندارد" };
    return launch(item);
  }

  // Resource Timing is page-wide: a neighbouring post can preload after the
  // clicked player. Never let request order or a recycled element decide on X.
  const posterKey = xAssetKey(msg.poster);
  if (posterKey || /^(?:blob:)?https:\/\/(?:www\.)?(?:x|twitter)\.com\//i.test(msg.pageUrl || src)) {
    const rows = (await readScan(tabId)).items || [];
    const recent = Array.isArray(msg.recent) ? msg.recent : [];
    const keys = new Set([...rows.map(i => i.url), ...recent].map(xAssetKey).filter(Boolean));
    const id = /^\d{8,}$/.test(msg.blobKey) ? msg.blobKey : '';
    const recentKeys = new Set(recent.map(xAssetKey).filter(Boolean));
    // Without page context, retain the legacy single-fragment hint. On a
    // known feed, even a lone recent request may be a neighbour's preload.
    const pool = !msg.pageUrl && !id && recentKeys.size === 1 ? recentKeys : keys;
    const possible = [...pool].filter(k => !id || k.endsWith(`/${id}`));
    const key = posterKey || (possible.length === 1 && possible[0]);
    if (key) {
      const master = xMaster(rows, key);
      if (master) return launch(master);
      return { ok: false, error: missingMaster };
    }
    if (keys.size) return { ok: false, error: 'چند ویدیو در تایم‌لاین پیدا شد؛ پست موردنظر را باز کن و دوباره بزن.' };
  }

  const resolved = await resolveBlobTarget(tabId, frameId, msg);
  if (!resolved.scoped.length) {
    if (resolved.ambiguous) {
      return {
        ok: false,
        error:
          "این ویدیو به‌طور قطعی شناسایی نشد؛ یک‌بار پخشش کن و دوباره بزن، یا از پنل دانلودش کن",
      };
    }
    return { ok: false, error: "این ویدیو از استریم محافظت‌شده می‌آید؛ برای ذخیره از دکمهٔ «ضبط» استفاده کن" };
  }

  const usable = markFragmentRows(resolved.scoped).filter(usableTargetRow);
  const item = pickBestOverlayRow(usable.length ? usable : resolved.scoped);
  if (!item) return { ok: false, error: "این ویدیو نشانی قابل دانلود ندارد" };

  return launch(item);
}

/**
 * Begin a page-side capture recording: create the job record and open its sink
 * in the offscreen document. The content script does the actual MediaRecorder
 * work and streams chunks to `captureChunk`.
 */
async function captureStart(senderTab, msg) {
  const tabId = senderTab != null && senderTab >= 0 ? senderTab : msg.tabId;
  const format = /mp4/i.test(str(msg.mime)) ? "mp4" : "webm";
  const job = createJob({
    itemId: `capture_${tabId}_${Date.now().toString(36)}`,
    tabId,
    pageUrl: msg.pageUrl || "",
    url: "",
    kind: "capture",
    title: msg.title || "recording",
  });
  // A capture is a live recording: it has no resumable state, and Stop saves it.
  job.live = true;
  job.format = format;
  job.concurrency = 1;
  await saveJob(job);
  broadcast({ type: "JOB_UPDATED", job });

  try {
    await sendToOffscreen({ type: "OFFSCREEN_CAPTURE_START", job });
  } catch (e) {
    await updateJob(job.id, (j) =>
      applyState(j, STATE.FAILED, { error: { code: ERROR.NETWORK, message: String(e) } })
    );
    broadcast({ type: "JOB_UPDATED", jobId: job.id });
    return { ok: false, error: "downloader unavailable" };
  }
  return { ok: true, jobId: job.id };
}

async function captureChunk(msg) {
  if (!msg || !msg.jobId) return { ok: false, error: "no capture job" };
  const reply = await sendToOffscreen({
    type: "OFFSCREEN_CAPTURE_CHUNK",
    jobId: msg.jobId,
    data: msg.data,
    seq: msg.seq,
    final: !!msg.final,
  });
  if (reply && reply.ok === false) {
    await updateJob(msg.jobId, (j) => ({
      ...j,
      note: reply.error || "recording chunk failed",
      captureFailed: true,
    })).catch(() => null);
  }
  return reply;
}

async function captureAbort(msg) {
  if (!msg || !msg.jobId) return { ok: false };
  await sendToOffscreen({ type: "OFFSCREEN_CAPTURE_ABORT", jobId: msg.jobId }).catch(() => null);
  const job = (await listJobs())[msg.jobId];
  if (job && RUNNING_STATES.includes(job.state)) {
    await updateJob(msg.jobId, (j) => applyState(j, STATE.FAILED, { note: "recording did not start" }));
    broadcast({ type: "JOB_UPDATED", jobId: msg.jobId });
  }
  await removeRefererRule(msg.jobId);
  return { ok: true };
}

async function captureClose(msg) {
  if (!msg || !msg.jobId) return { ok: false, error: "no job" };
  const job = (await listJobs())[msg.jobId];
  if (!job) return { ok: false, error: "no such job" };
  await updateJob(msg.jobId, (j) => applyState(j, STATE.FINALIZING, { note: "saving the recording" }));
  broadcast({ type: "JOB_UPDATED", jobId: msg.jobId });
  const reply = await sendToOffscreen({ type: "OFFSCREEN_CAPTURE_CLOSE", job });
  if (!reply || reply.ok !== true) {
    // Nothing was recorded (or the sink failed): settle the job honestly instead
    // of leaving it parked on `finalizing` forever.
    await updateJob(msg.jobId, (j) =>
      applyState(j, STATE.FAILED, { note: (reply && reply.error) || "the recording could not be saved" })
    );
    broadcast({ type: "JOB_UPDATED", jobId: msg.jobId });
    return reply || { ok: false, error: "no response" };
  }
  return reply;
}

/**
 * Hand a job to the offscreen worker, and keep asking while it is still busy.
 *
 * The worker refuses a job whose previous run it still believes is alive, and
 * its own ending — which clears that belief — trails the failure it just
 * reported by a hair. Without a retry a requeued job would sit in `queued`
 * forever, so the refusal is waited out instead of being taken as final.
 *
 * The wait is bounded but patient (0.4s + 0.8s + 1.6s + 2.4s ≈ 5.2s in four
 * retries). A single 1.2s retry was not enough on a busy machine: an offscreen
 * worker that is merging or finalising a large file, or whose timers are being
 * throttled, can clear its flag later than that — and a refused handoff spends
 * the job's one automatic expired-URL rescue, which leaves the download failed
 * with no way back. Only "already running" is retried; every other refusal is
 * an answer and is returned straight away.
 */
async function startOffscreenJob(job) {
  let payload = job;
  if (job && job.kind === "youtube" && job.youtube?.id && !job.youtube.videoUrl) {
    try {
      const fresh = await ytPlayerForJob(job.youtube.id, job.youtube.visitor || "", job.tabId);
      const tracks = pickYoutubeTracks(fresh.meta, job.youtube.height ? { height: job.youtube.height, itag: job.youtube.itag } : null);
      payload = { ...job, youtube: { ...job.youtube, videoUrl: tracks.video.url, audioUrl: tracks.audio.url, videoSize: Number(tracks.video.contentLength) || 0, audioSize: Number(tracks.audio.contentLength) || 0, height: Number(tracks.video.height) || 0, videoItag: Number(tracks.video.itag) || 0, audioItag: Number(tracks.audio.itag) || 0 } };
    } catch (e) {
      const message = (e && e.message) || String(e);
      await failStart(job.id, { code: ERROR.NETWORK, message }, message);
      return { ok: false, reason: message };
    }
  }
  let reply = await sendToOffscreen({ type: "OFFSCREEN_START_JOB", job: payload });
  for (const delay of [400, 800, 1600, 2400]) {
    if (!(reply && reply.ok === false && reply.reason === "already running")) break;
    await new Promise((r) => setTimeout(r, delay));
    reply = await sendToOffscreen({ type: "OFFSCREEN_START_JOB", job });
  }
  return reply;
}

/**
 * Fail a job whose retry never reached the worker, keeping the reason visible.
 *
 * Leaving it in `queued` — what both retry paths used to do when the handoff
 * threw — is the worst of the options: a queued row shows no progress, no
 * reason and no retry button, so the download silently disappears from the
 * user's point of view while its partial file stays on disk. The original error
 * is preferred over a generic network message, because the user's problem is
 * still the old one.
 */
async function failStart(jobId, error, message) {
  const next = await updateJob(jobId, (j) => {
    if (!canTransition(j.state, STATE.FAILED)) return j;
    return applyState(j, STATE.FAILED, {
      error: error || { code: ERROR.NETWORK, message },
      recovering: false,
    });
  });
  if (next) broadcast({ type: "JOB_UPDATED", job: next });
  return next;
}

/**
 * Resume a job from its saved segment progress. The OPFS partial file is
 * already on disk and completed segments are in job.segments, so the engine
 * skips them: a segment is never fetched twice.
 */
async function resumeJob(jobId) {
  const job = (await listJobs())[jobId];
  if (!job) throw new Error("job not found");
  if (job.kind === "youtube") {
    // Re-resolve public metadata on every start/retry. Signed URLs are never
    // stored or replayed. Keep the chosen quality.
    const id = job.youtube && job.youtube.id;
    if (!id) return { ok: false, error: "شناسهٔ ویدیوی یوتیوب پیدا نشد." };
    const queued = await updateJob(jobId, (j) => applyState(j, STATE.QUEUED, { error: null, recoverAttempts: 0, recovering: false, note: "resuming..." }));
    if (!queued || queued.state !== STATE.QUEUED) return { ok: false, error: "ادامهٔ این دانلود ممکن نیست." };
    const started = await startOffscreenJob(queued);
    if (started && started.ok === false) {
      return { ok: false, error: started.reason || "شروع دوبارهٔ یوتیوب ممکن نشد." };
    }
    broadcast({ type: "JOB_UPDATED", jobId });
    return (await listJobs())[jobId];
  }

  // A live recording has no resumable state: its partial file is a growing
  // recording, not a set of completed segments. Resuming would restart the
  // recording, so say so instead of quietly writing a second copy.
  if (job.kind === "live") {
    return { ok: false, error: "ضبط زنده قابل ادامه نیست؛ یک ضبط تازه آغاز کنید." };
  }

  // Expired signature: re-detect on the tab first, so the retry uses a fresh URL
  // instead of replaying the dead one. The question is asked of the job as it
  // was *before* the requeue clears its error — asking afterwards (what this
  // used to do) meant a cleared error always answered it and the refresh below
  // could never run.
  const fresh =
    job.error && isExpiredUrlError(job.error.code) ? await refreshUrlForJob(job).catch(() => job) : job;

  // A retry is a fresh decision by the user, so it gets the automatic
  // expired-URL rescue once more: `recoverAttempts` counts claims, and without
  // the reset a job that had already spent its single rescue could never come
  // back from a rotated signature.
  const queued =
    (await updateJob(jobId, (j) =>
      applyState(j, STATE.QUEUED, {
        error: null,
        note: "resuming...",
        recoverAttempts: 0,
        recovering: false,
      })
    )) || job;
  broadcast({ type: "JOB_UPDATED", job: queued });

  const run = fresh && fresh.url && fresh.url !== queued.url ? { ...queued, url: fresh.url } : queued;
  try {
    const reply = await startOffscreenJob(run);
    if (reply && reply.ok === false) {
      console.warn("[vg] retry was refused by the worker", reply.reason);
      await failStart(jobId, job.error, `the downloader refused the retry: ${reply.reason || "unknown"}`);
      return { ok: false, error: "شروع دوبارهٔ دانلود ممکن نشد؛ کمی بعد دوباره تلاش کنید." };
    }
  } catch (e) {
    console.warn("[vg] retry could not be started", e);
    await failStart(jobId, job.error, `could not reach the downloader: ${(e && e.message) || e}`);
    return { ok: false, error: "ارتباط با موتور دانلود برقرار نشد؛ کمی بعد دوباره تلاش کنید." };
  }
  return (await listJobs())[jobId];
}

/** The origin and path of a URL — what has to match before we trust a refresh. */
function urlPath(raw) {
  try {
    const u = new URL(raw);
    return { origin: u.origin, path: u.pathname };
  } catch {
    return { origin: "", path: String(raw || "") };
  }
}

/**
 * Re-run detection on the job's tab and adopt a fresher URL — but only when the
 * candidate is provably the same stream.
 *
 * A signed URL keeps its origin and path and rotates its query string, which is
 * the only shape we accept. Matching on `kind` alone (what this used to do)
 * means a page that plays two videos can hand job A the URL of video B: the
 * download then succeeds and the user gets the wrong file, which is far worse
 * than retrying a dead URL and reporting the real error. When no provable
 * refresh exists the job keeps its URL and the retry runs against it, since the
 * caller has already re-applied the Referer rule and the fresh cookies.
 */
function sameMediaIdentity(oldUrl, newUrl) {
  if (!oldUrl || !newUrl) return false;
  const a = normalizeUrl(oldUrl);
  const b = normalizeUrl(newUrl);
  if (a && a === b) return true;
  const pa = urlPath(oldUrl);
  const pb = urlPath(newUrl);
  if (!pa.origin || pa.origin !== pb.origin || pa.path !== pb.path) return false;
  // Same origin+path with a rotated query: only accept when the candidate
  // names the same stream by a shared media id, or has an identical basename
  // and no conflicting selector query parameters.
  const qa = new URL(oldUrl);
  const qb = new URL(newUrl);
  const selectors = ["id", "v", "video", "videoId", "media", "mediaId", "clip", "clipId", "variant"];
  for (const k of selectors) {
    const va = qa.searchParams.get(k);
    const vb = qb.searchParams.get(k);
    if (va && vb && va !== vb) return false;
  }
  const shared = sharedMediaId(oldUrl, newUrl);
  const baseA = pa.path.split("/").pop() || "";
  const baseB = pb.path.split("/").pop() || "";
  if (shared) return true;
  if (baseA && baseA === baseB) return true;
  return false;
}

async function refreshUrlForJob(job) {
  if (job.kind === "youtube") return job;
  if (job.tabId == null || job.tabId < 0) return job;
  const settings = await getSettings();
  const oldVerdict = evaluateMediaEndpoint(job.url, { hasMediaExtension: true, evidence: "network-media", exceptions: settings.localExceptions || [] });
  if (!oldVerdict.allowed) return job;
  await rescanTab(job.tabId);
  const after = await readScan(job.tabId);

  const candidates = after.items.filter((i) => {
    if (!i.url || i.placeholder || i.url === job.url) return false;
    const verdict = evaluateMediaEndpoint(i.url, { hasMediaExtension: true, evidence: "network-media", exceptions: settings.localExceptions || [] });
    if (!verdict.allowed) return false;
    return sameMediaIdentity(job.url, i.url);
  });
  // Prefer an exact normalized match; otherwise the newest matching candidate.
  const fresh = candidates.find((i) => normalizeUrl(i.url) === normalizeUrl(job.url)) || candidates[0];
  if (!fresh) {
    return (await updateJob(job.id, (j) => ({ ...j, note: "no fresher URL found; retrying the same address" }))) || job;
  }

  return (
    (await updateJob(job.id, (j) => ({ ...j, url: fresh.url, note: "URL refreshed from a fresh detection" }))) || job
  );
}

/** A live recording carries kind "live"; older records may only carry `live`. */
function isLiveJob(job) {
  return !!job && (job.kind === "live" || job.live === true);
}

/**
 * Stop a job.
 *
 * A normal download is cancelled: it stops where it is and parks in `paused`,
 * and Resume picks the segments up again. A live recording is *not* pausable —
 * there is nothing to resume later — so stopping it means "finish the file with
 * what you have already recorded". That finish path lives in the worker
 * (`verifying -> finalizing -> JOB_READY_TO_SAVE`), so the job must be left in a
 * running state for it to land in `done`; forcing `paused` here used to strand
 * the recording with its bytes on disk and no way to reach the file.
 */
async function cancelJob(jobId) {
  const before = (await listJobs())[jobId];
  try {
    await sendToOffscreen({ type: "OFFSCREEN_CANCEL_JOB", jobId });
  } catch {
    /* nothing running */
  }

  if (before && isLiveJob(before) && isRunningJob(before)) {
    const job = await updateJob(jobId, (j) => ({ ...j, stopping: true, note: "stopping the recording" }));
    await removeRefererRule(jobId);
    broadcast({ type: "JOB_UPDATED", jobId });
    armStopWatchdog(jobId);
    return job;
  }

  const job = await updateJob(jobId, (j) => {
    if (canTransition(j.state, STATE.PAUSED)) return applyState(j, STATE.PAUSED, { note: "cancelled by user" });
    // Verifying/finalizing are local, near-instant steps and cannot be paused
    // without leaving a half-handed-off file; say so instead of doing nothing.
    return { ...j, note: "finishing locally — this cannot be stopped now" };
  });
  await removeRefererRule(jobId);
  broadcast({ type: "JOB_UPDATED", jobId });
  return job;
}

/** States in which a job still owns the downloader. */
function isRunningJob(job) {
  return ["queued", "resolving", "downloading", "verifying", "finalizing"].includes(job.state);
}

/**
 * Backstop for the live-stop race: if the abort arrives before the recorder got
 * far enough to have anything to finalize, the worker never emits a state
 * change and the job would sit on "downloading" forever. Eight seconds is far
 * longer than the graceful stop takes on any run we have measured.
 */
function armStopWatchdog(jobId) {
  setTimeout(async () => {
    try {
      const job = (await listJobs())[jobId];
      if (!job || !job.stopping || !isRunningJob(job)) return;
      await updateJob(jobId, (j) =>
        applyState(j, STATE.INTERRUPTED, { stopping: false, note: "stopped before anything could be saved" })
      );
      broadcast({ type: "JOB_UPDATED", jobId });
    } catch {
      /* the record may have been deleted meanwhile */
    }
  }, STOP_GRACE_MS);
}

/**
 * Reconcile persisted jobs with reality. Runs on startup, install, update and
 * every wake-up. This is what turns a job killed with the browser into
 * `interrupted` (with Resume) instead of leaving it stuck on "downloading".
 */
async function reconcileJobs() {
  const jobs = await listJobs();
  const changed = [];

  let live = [];
  let offscreenAlive = true;
  try {
    const r = await chrome.runtime.sendMessage({ type: "OFFSCREEN_ACTIVE_JOBS" });
    if (r && Array.isArray(r.jobs)) live = r.jobs;
    else offscreenAlive = false;
  } catch {
    // No offscreen document => nothing is running, so no job is in its window.
    offscreenAlive = false;
  }

  for (const job of Object.values(jobs)) {
    if (!RUNNING_STATES.includes(job.state)) continue;
    if (live.includes(job.id)) continue;
    // A missing offscreen document settles it immediately: nothing can be
    // running. The grace window only applies when one exists but has not
    // registered this job yet.
    if (offscreenAlive && Date.now() - (job.updatedAt || job.createdAt || 0) < RECONCILE_GRACE_MS) continue;
    await updateJob(job.id, (j) =>
      applyState(j, STATE.INTERRUPTED, {
        // A recording cannot be continued mid-file, so do not promise a Resume
        // that the refusal in resumeJob() would then have to take back.
        note:
          j.kind === "live"
            ? "the extension stopped while this recording was running — a recording cannot be continued, start a new one"
            : "the extension stopped while this job was running — Resume continues from the saved progress",
      })
    );
    changed.push(job.id);
  }

  // A job whose browser download finished (or failed) while the service worker
  // was asleep. `settleDownload` is the same path the live listener uses, so a
  // completion that raced an eviction still lands the job in `done`.
  for (const job of Object.values(jobs)) {
    if (job.state !== STATE.FINALIZING || !job.downloadId) continue;
    let dl = null;
    try {
      [dl] = await chrome.downloads.search({ id: job.downloadId });
    } catch {
      continue; // downloads API unavailable
    }
    if (!dl) continue;
    if (dl.state === "complete" || dl.state === "interrupted") {
      const settled = await settleDownload(job.downloadId, dl.state);
      if (!settled) {
        // No pending handoff record (it predates this build, or the session was
        // cleared): settle the record directly from the browser's own answer so
        // the job cannot stay stuck on `finalizing` forever.
        await updateJob(job.id, (j) =>
          dl.state === "complete"
            ? applyState(j, STATE.DONE, { note: "", error: null })
            : applyState(j, STATE.FAILED, {
                error: { code: ERROR.NETWORK, message: "the browser interrupted the save" },
                note: "the browser interrupted the save",
              })
        );
        changed.push(job.id);
      }
    }
  }

  for (const id of changed) broadcast({ type: "JOB_UPDATED", jobId: id });
  return changed;
}

// ---------------------------------------------------------------------------
// Download handoff: blob URL (created in the offscreen doc) -> chrome.downloads
// ---------------------------------------------------------------------------

/** Pending handoffs, persisted so a service-worker eviction cannot lose them. */
async function rememberHandoff(downloadId, blobUrl, jobId) {
  const { [BLOBS_KEY]: map } = await chrome.storage.session.get(BLOBS_KEY);
  const next = { ...(map || {}), [downloadId]: { blobUrl, jobId, at: Date.now() } };
  await chrome.storage.session.set({ [BLOBS_KEY]: next }).catch(() => {});
  return next;
}

async function recallHandoff(downloadId) {
  const { [BLOBS_KEY]: map } = await chrome.storage.session.get(BLOBS_KEY);
  return (map || {})[downloadId] || null;
}

async function forgetHandoff(downloadId) {
  const { [BLOBS_KEY]: map } = await chrome.storage.session.get(BLOBS_KEY);
  if (!map || !(downloadId in map)) return;
  const next = { ...map };
  delete next[downloadId];
  await chrome.storage.session.set({ [BLOBS_KEY]: next }).catch(() => {});
}

/**
 * Release a handoff's blob URL and DNR rule in the offscreen document.
 * Best effort: the offscreen document outlives the service worker but not the
 * browser, and a blob URL dies with the document that created it anyway.
 */
async function releaseHandoff(blobUrl) {
  try {
    await chrome.runtime.sendMessage({ type: "OFFSCREEN_RELEASE_BLOB", blobUrl });
  } catch {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Settle a job once the browser has finished (or failed) writing its file.
 *
 * Shared by the live `onChanged` listener and the reconcile sweep, so a
 * completion that arrived while the service worker was asleep is not lost.
 */
async function settleDownload(downloadId, state) {
  const rec = await recallHandoff(downloadId);
  if (!rec) return false;
  await forgetHandoff(downloadId);
  await removeRefererRule(rec.jobId);

  if (state === "complete") {
    let filePath = "";
    let dlBytes = 0;
    try {
      const [dl] = await chrome.downloads.search({ id: downloadId });
      filePath = dl ? dl.filename : "";
      dlBytes = dl ? Number(dl.fileSize || dl.totalBytes || 0) : 0;
    } catch {
      /* ignore */
    }
    await updateJob(rec.jobId, (j) => {
      const patch = {
        error: null,
        note: "",
        stopping: false,
        output: { path: filePath, format: j.format, size: dlBytes || j.bytes, verified: true },
      };
      // The browser says the file is on disk, so `done` is the truth even when
      // the state machine would rather not jump there from `interrupted`.
      if (canTransition(j.state, STATE.DONE)) return applyState(j, STATE.DONE, patch);
      return {
        ...j,
        ...patch,
        state: STATE.DONE,
        updatedAt: Date.now(),
        history: [...(j.history || []), { state: STATE.DONE, at: Date.now(), note: "saved by the browser" }],
      };
    });
    await sweepFiles();
  } else {
    await updateJob(rec.jobId, (j) =>
      applyState(j, STATE.FAILED, {
        error: { code: ERROR.NETWORK, message: "the browser interrupted the save" },
        note: "the browser interrupted the save",
      })
    );
  }

  await releaseHandoff(rec.blobUrl);
  broadcast({ type: "JOB_UPDATED", jobId: rec.jobId });
  return true;
}

async function saveFromOffscreen({ jobId, blobUrl, filename, bytes, format }) {
  const settings = await getSettings();
  const sub = sanitizeSubfolder(settings.subfolder);
  const path = sub ? `${sub}/${filename}` : filename;

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: blobUrl,
      filename: path,
      saveAs: false,
      conflictAction: "uniquify",
    });
  } catch (e) {
    await releaseHandoff(blobUrl);
    throw e;
  }

  // Persist BEFORE returning: the download can finish, and the worker can be
  // evicted, before the next line runs.
  await rememberHandoff(downloadId, blobUrl, jobId);

  await updateJob(jobId, (j) => ({
    ...j,
    downloadId,
    filename: path,
    bytes: bytes || j.bytes,
    format: format || j.format,
  }));
  broadcast({ type: "JOB_UPDATED", jobId });
  return downloadId;
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  const state = delta.state.current;
  if (state !== "complete" && state !== "interrupted") return;
  await settleDownload(delta.id, state);
});

// ---------------------------------------------------------------------------
// Detection orchestration
// ---------------------------------------------------------------------------

/** Ask every frame of a tab to scan. Explicit action only — never polled. */
async function rescanTab(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content/detect.js"],
    });
  } catch {
    // Restricted pages (chrome://, the Web Store) refuse injection. The
    // declared content script may still be present, so we try messaging next.
  }
  try {
    await chrome.tabs.sendMessage(tabId, { type: "SCAN_NOW" });
  } catch {
    /* no receiver in this tab */
  }
}

// A new document in a tab invalidates the previous list.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status === "loading") earlyFailures.delete(tabId);
  if (changeInfo.status === "complete") {
    // A navigation completed. If a fresh scan was written during this load
    // (content script reported DETECTED before `complete`), keep it; only clear
    // stale rows from a previous document, then ask for a new scan.
    try {
      recentPlaylists.delete(tabId);
      await withScanLock(tabId, async () => {
        const current = await readScan(tabId);
        const fresh = current && Array.isArray(current.items) && current.items.some((i) => i.discoveredAt && Date.now() - i.discoveredAt < 5000);
        if (!fresh) await chrome.storage.session.remove(SCAN_PREFIX + tabId);
      });
      const countNow = ((await readScan(tabId).catch(() => ({ items: [] }))).items || []).filter((i) => i && !i.placeholder && i.url).length;
      await chrome.action.setBadgeText({ tabId, text: countNow ? String(countNow) : "" });
    } catch {
      /* tab closed */
    }
    // Storage (`scan:<tabId>` / `chrome.storage.session.onChanged`) is the single
    // source of truth for the panel. Never broadcast an empty list here: a
    // broadcast could arrive just after the content script's fresh DETECTED
    // write and wipe the rows on screen. A fresh rescan covers the new page.
    setTimeout(() => { rescanTab(tabId).catch(() => {}); }, 250);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  earlyFailures.delete(tabId);
  recentPlaylists.delete(tabId);
  chrome.storage.session.remove(SCAN_PREFIX + tabId).catch(() => {});
});

// ---------------------------------------------------------------------------
// Progress from the offscreen document
// ---------------------------------------------------------------------------

/**
 * Progress throttling.
 *
 * Every completed segment emitted a JOB_PROGRESS message, each one doing a
 * read-modify-write of the whole jobs map in chrome.storage.local and a
 * full broadcast to the panel. On a 1000-segment HLS stream that is 2000
 * storage writes and 2000 panel repaints (one per segment plus one per
 * JOB_SEGMENT_DONE) while the download is running. Pure progress ticks are
 * therefore coalesced to one write per PROGRESS_FLUSH_MS, keyed by jobId, and
 * flushed immediately whenever the message carries a state change, error,
 * note or numeric total (the state machine must see those at once).
 */
const PROGRESS_FLUSH_MS = 250;
const pendingProgress = new Map(); // jobId -> { msg, timer }
const lastProgressWrite = new Map(); // jobId -> ms

function isUrgentProgress(msg) {
  return !!(
    msg.state ||
    msg.error !== undefined ||
    msg.planFormat ||
    msg.stopReason !== undefined ||
    msg.mergeSkipped !== undefined ||
    msg.mergeFailed !== undefined ||
    typeof msg.segmentsTotal === "number" ||
    typeof msg.duration === "number" ||
    msg.live === true
  );
}

async function handleProgress(msg) {
  const { jobId } = msg;
  if (!jobId) return null;
  if (!(await listJobs())[jobId]) return null;

  // Coalesce rapid, non-urgent ticks so storage is not rewritten per segment.
  if (!isUrgentProgress(msg)) {
    // Merge onto an already queued tick for this job so the latest numbers win.
    const prevP = pendingProgress.get(jobId);
    if (prevP) {
      prevP.msg = { ...prevP.msg, ...msg };
      const since = Date.now() - (lastProgressWrite.get(jobId) || 0);
      if (since < PROGRESS_FLUSH_MS) return null; // timer will flush the merged tick
      // Due now: let it fall through and clear the queued timer.
      clearTimeout(prevP.timer);
      pendingProgress.delete(jobId);
    } else {
      const since = Date.now() - (lastProgressWrite.get(jobId) || 0);
      if (since < PROGRESS_FLUSH_MS) {
        const timer = setTimeout(() => {
          const queued = pendingProgress.get(jobId);
          pendingProgress.delete(jobId);
          if (queued) void handleProgress({ ...queued.msg, __flushed: true }).catch(() => {});
        }, Math.max(1, PROGRESS_FLUSH_MS - since));
        pendingProgress.set(jobId, { msg, timer });
        return null;
      }
    }
  } else {
    const prevP = pendingProgress.get(jobId);
    if (prevP) {
      clearTimeout(prevP.timer);
      pendingProgress.delete(jobId);
      // Do not drop a merged non-urgent tick when an urgent event arrives:
      // fold its numeric payload underneath the urgent one so the last byte
      // count survives into the state write.
      msg = { ...prevP.msg, ...msg };
    }
  }
  lastProgressWrite.set(jobId, Date.now());

  const updated = await updateJob(jobId, (j) => {
    if (FINISHED_STATES.includes(j.state) && msg.state && !FINISHED_STATES.includes(msg.state) && !j.recovering) {
      return j; // a late worker tick must not resurrect a finished job
    }
    if (FINISHED_STATES.includes(j.state) && !msg.state && !j.recovering) {
      return j; // ignore late progress after completion/failure
    }
    let next = { ...j };
    if (msg.note !== undefined) next.note = msg.note;
    if (msg.planFormat) next.format = msg.planFormat;
    if (msg.variant) next.variant = msg.variant;
    if (Array.isArray(msg.variants) && msg.variants.length) next.variants = msg.variants;
    if (typeof msg.duration === "number") next.duration = msg.duration;
    if (msg.error !== undefined) next.error = msg.error;
    // Live recording facts. The worker emits these for a recording and never
    // for a VOD job, so a VOD job simply keeps its defaults.
    if (msg.live !== undefined) next.live = !!msg.live;
    if (typeof msg.recordedSec === "number") next.recordedSec = msg.recordedSec;
    if (msg.sequenceGaps !== undefined) next.sequenceGaps = msg.sequenceGaps;
    if (msg.stopReason !== undefined) next.stopReason = msg.stopReason;
    if (msg.mergeSkipped !== undefined) next.mergeSkipped = msg.mergeSkipped;
    if (msg.mergeFailed !== undefined) next.mergeFailed = msg.mergeFailed;
    if (msg.variant && msg.variant.height) next.variant = { ...(next.variant || {}), ...msg.variant };

    const p = { ...(next.progress || {}) };
    if (typeof msg.segmentsDone === "number") p.segmentsDone = msg.segmentsDone;
    if (typeof msg.segmentsTotal === "number") p.segmentsTotal = msg.segmentsTotal;
    if (typeof msg.bytes === "number") p.bytesReceived = msg.bytes;
    if (typeof msg.bytesTotal === "number") p.bytesTotal = msg.bytesTotal;
    if (p.segmentsTotal > 0) p.percent = Math.min(100, Math.round((p.segmentsDone / p.segmentsTotal) * 100));
    else if (p.bytesTotal > 0) p.percent = Math.min(100, Math.round((p.bytesReceived / p.bytesTotal) * 100));
    next.progress = p;

    if (msg.state) next = applyState(next, msg.state, {});
    // The expired-URL rescue is claimed by this very write, not by a second one.
    return claimExpiredUrlRecovery(j, next);
  });

  // Auto-recovery for an expired signed URL, exactly once per job:
  //   1. a Referer/Origin rule for the media host (many CDNs need one)
  //   2. re-run detection so the retry uses a fresh URL
  //   3. resume from the failed segment, never from zero
  //
  // The claim is already in storage: it rides on the failure write above, before
  // the broadcast below. Claiming in a *second* write left a window in which the
  // job was a plain dead `failed` — a rescuing job that the panel, or anything
  // polling storage, could read as finished with the old 403 still attached.
  const recovery = updated && updated.recovering ? updated : null;
  if (updated && FINISHED_STATES.includes(updated.state)) {
    const pend = pendingProgress.get(jobId);
    if (pend) {
      clearTimeout(pend.timer);
      pendingProgress.delete(jobId);
    }
  }

  broadcast({ type: "JOB_UPDATED", jobId });

  if (recovery) await runExpiredUrlRecovery(recovery);

  return updated;
}

/**
 * The one-shot rescue claim for an expired signed URL, applied *inside* the
 * write that records the failure (`previous` is the job as it was stored before
 * it).
 *
 * The counter is incremented, never merely set. The old guard returned the
 * *unchanged* job for an already-claimed one, and the caller's
 * `recoverAttempts !== 1` test then read that stale 1 as a fresh claim: the
 * "exactly once" rescue became an unbounded retry loop in which a dead URL
 * re-ran twice a second for as long as the panel was open, rewriting the job —
 * and its growing history — to storage on every cycle.
 *
 * `recovering` is the flag the panel shows its «بازیابی نشانی» state for. It is
 * raised only by a claim that is actually honoured, and cleared by the requeue
 * (or by a refused start), so a spent rescue never keeps a row waiting.
 */
function claimExpiredUrlRecovery(previous, next) {
  if (next.kind === "youtube") return next;
  if (next.state !== STATE.FAILED || next.recovering) return next;
  if (!next.error || !isExpiredUrlError(next.error.code)) return next;
  if (previous.recoverAttempts) return next;
  return {
    ...next,
    recoverAttempts: 1,
    recovering: true,
    note: "URL expired, re-detecting and retrying",
  };
}

/** Run the recovery claimed by `claimExpiredUrlRecovery`. */
async function runExpiredUrlRecovery(job) {
  await addRefererRule(job);
  broadcast({ type: "JOB_UPDATED", jobId: job.id });

  // Re-detection is best effort. When it fails the retry still goes out with
  // the address we already have: swallowing the error here used to strand the
  // job in `failed` with no trace of why the retry never happened.
  let address = job.url;
  try {
    const fresh = await refreshUrlForJob(job);
    if (fresh && fresh.url) address = fresh.url;
  } catch (err) {
    console.warn("[vg] re-detection before retry failed", err);
  }

  try {
    const requeued = await updateJob(job.id, (j) =>
      applyState(j, STATE.QUEUED, {
        error: null,
        note: "retrying after re-detection",
        recovering: false,
      })
    );
    if (!requeued || requeued.state !== STATE.QUEUED) {
      console.warn("[vg] expired-URL recovery could not requeue", job.id, requeued && requeued.state);
      return;
    }
    const toRun = address !== job.url ? { ...requeued, url: address } : requeued;
    const started = await startOffscreenJob(toRun);
    if (started && started.ok === false) {
      console.warn("[vg] expired-URL retry was refused by the worker", started.reason);
      await failStart(job.id, job.error, `the downloader refused the retry: ${started.reason || "unknown"}`);
    }
  } catch (err) {
    console.warn("[vg] expired-URL retry could not be started", err);
    await failStart(job.id, job.error, `could not reach the downloader: ${(err && err.message) || err}`);
  }
  broadcast({ type: "JOB_UPDATED", jobId: job.id });
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

/**
 * A `sendResponse` that cannot throw.
 *
 * The panel can close at any instant, which invalidates the message port; a
 * later reply then throws "The message port closed before a response was
 * received". Every async branch below answers through this, so one closed port
 * cannot take down the whole router.
 */
function safeRespond(sendResponse) {
  return (value) => {
    try {
      sendResponse(value);
    } catch {
      /* the port is gone; nothing to answer */
    }
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  const reply = safeRespond(sendResponse);

  const senderTab = sender.tab ? sender.tab.id : -1;
  const frameId = sender.frameId ?? 0;

  switch (msg.type) {
    case "DETECTED": {
      const tabId = senderTab >= 0 ? senderTab : msg.tabId;
      if (tabId == null || tabId < 0) {
        reply({ ok: false, error: "no tab" });
        return true;
      }
      addDetected(tabId, { ...msg, frameId }).then(
        (item) => reply({ ok: true, id: item && item.id }),
        (e) => reply({ ok: false, error: String(e) })
      );
      return true;
    }

    case "DRM_SIGNAL": {
      const tabId = senderTab >= 0 ? senderTab : msg.tabId;
      markDrm(tabId, msg).then(
        () => reply({ ok: true }),
        () => reply({ ok: false })
      );
      return true;
    }

    case "YT_DETECTED": {
      const tabId = senderTab >= 0 ? senderTab : msg.tabId;
      ytDetect(tabId, { ...msg, pageUrl: msg.pageUrl || (sender.tab && sender.tab.url) || "" }).then(
        (item) => reply({ ok: !!item, item }),
        (e) => reply({ ok: false, error: (e && e.message) || String(e) })
      );
      return true;
    }

    case "YT_GET_VARIANTS": {
      (async () => {
        const id = youtubeId(msg.url || "") || str(msg.id);
        let entry = ytCache.get(id);
        if (!entry || !entry.meta) entry = await ytResolve(id, { visitor: msg.visitor || ytCache.get(id)?.visitor || "", tabId: msg.tabId ?? senderTab });
        if (!entry || !entry.summary?.ok) return { ok: false, error: entry?.summary?.error || "فهرست کیفیت‌های یوتیوب در دسترس نیست." };
        const variants = entry.summary.video.map(v => ({ uri: youtubeVariantUri(v.itag, v.height), itag: v.itag, height: v.height, width: v.width, fps: v.fps, bandwidth: v.bitrate, codecs: v.codecs, name: v.height + "p" + (v.fps > 30 ? " " + v.fps + "fps" : "") }));
        return { ok: true, type: "youtube", variants, best: variants[0] || null, audio: entry.summary.audio[0] || null, title: entry.summary.title, duration: entry.summary.duration, drm: null, isLive: false };
      })().then(reply, (e) => reply({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    case "START_YT_JOB": {
      const tabId = senderTab >= 0 ? senderTab : (msg.tabId ?? -1);
      const id = String(msg.id || youtubeId(msg.url || ""));
      (async () => {
        if (!id) return { ok: false, error: "ویدیوی یوتیوب در این صفحه پیدا نشد." };
        let item = null;
        if (tabId >= 0) item = ytItemOf(await readScan(tabId), id);
        let entry = ytCache.get(id);
        if (!entry || !entry.summary?.ok || !entry.meta) {
          try { entry = await ytPlayerForJob(id, "", tabId); }
          catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
        }
        if (!item) {
          item = ytPublicItem(id, entry.summary, msg.url || "");
          if (tabId >= 0) await addDetected(tabId, { ...item, source: "youtube" });
        }
        // Highest quality with the AAC audio track, through the same engine
        // and persisted job list as the panel download button.
        const job = await startYoutubeJob({ tabId, item, variant: null, fresh: entry });
        return job && job.ok === false ? job : { ok: true, jobId: job.id };
      })().then(reply, (e) => reply({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    case "YT_REFRESH": {
      const id = str(msg.id);
      (async () => {
        if (!id) return { ok: false, error: "ویدیوی مشخصی برای تازه‌سازی پیدا نشد." };
        ytCache.delete(id);
        const entry = await ytResolve(id, { visitor: msg.visitor || "", tabId: msg.tabId ?? senderTab });
        return entry && entry.summary?.ok ? { ok: true } : { ok: false, error: entry?.summary?.error || "تازه‌سازی اطلاعات یوتیوب ناموفق بود." };
      })().then(reply, (e) => reply({ ok: false, error: String(e) }));
      return true;
    }

    case "GET_SCAN": {
      readScan(msg.tabId).then(
        (s) => reply(s),
        () => reply({ items: [], updatedAt: 0 })
      );
      return true;
    }

    case "RESCAN": {
      rescanTab(msg.tabId).then(
        () => reply({ ok: true }),
        (e) => reply({ ok: false, error: String(e) })
      );
      return true;
    }

    case "GET_JOBS": {
      listJobs().then(
        (jobs) => reply({ jobs: Object.values(jobs).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)) }),
        () => reply({ jobs: [] })
      );
      return true;
    }

    // The content script cannot import core/classify.mjs, so it keeps a copy of
    // the extension lists and asks for the canonical ones here. This is what
    // makes the three files structurally identical instead of accidentally so:
    // content/detect.js rebuilds its regexes from this reply.
    case "MEDIA_EXTENSIONS": {
      reply({
        ok: true,
        hls: [...HLS_EXTENSIONS],
        dash: [...DASH_EXTENSIONS],
        direct: [...DIRECT_EXTENSIONS],
      });
      return false;
    }

    case "NETWORK_STATUS": {
      reply(networkStatus());
      return false;
    }

    case "GET_SETTINGS": {
      getSettings().then(
        (s) => reply(s),
        () => reply(DEFAULTS)
      );
      return true;
    }

    case "SET_SETTINGS": {
      (async () => {
        const incoming = msg.settings || {};
        const next = { ...(await getSettings()), ...incoming };
        if ("localExceptions" in incoming) next.localExceptions = sanitizeExceptions(incoming.localExceptions);
        if (typeof next.concurrency === "number") next.concurrency = Math.max(1, Math.min(8, Math.round(next.concurrency) || 4));
        await chrome.storage.local.set({ [SETTINGS_KEY]: next });
        reply(next);
      })();
      return true;
    }

    // ---- variant listing, resolved in the offscreen document --------------
    case "LIST_VARIANTS": {
      sendToOffscreen({ type: "OFFSCREEN_LIST_VARIANTS", url: msg.url }).then(
        (r) => {
          // A master is the whole video; remember it so a one-click download of a
          // blob: player ranks the master above any child piece it saw.
          if (r && r.ok && r.type === "master" && typeof msg.url === "string") masterishUrls.add(msg.url);
          reply(r || { ok: false, error: "no response" });
        },
        (e) => reply({ ok: false, error: String(e) })
      );
      return true;
    }

    // ---- job control -----------------------------------------------------
    case "START_JOB": {
      startJob(msg).then(
        // startJob answers refusals itself ({ok:false,...}), so pass its answer
        // through untouched rather than wrapping it as a success.
        (job) => reply(job && job.ok === false ? job : { ok: true, job }),
        (e) => reply({ ok: false, error: (e && e.message) || String(e) })
      );
      return true;
    }

    case "RESUME_JOB": {
      resumeJob(msg.jobId).then(
        (job) => reply(job && job.ok === false ? job : { ok: true, job }),
        (e) => reply({ ok: false, error: (e && e.message) || String(e) })
      );
      return true;
    }

    case "CANCEL_JOB": {
      cancelJob(msg.jobId).then(
        () => reply({ ok: true }),
        (e) => reply({ ok: false, error: String(e) })
      );
      return true;
    }

    case "DELETE_JOB": {
      // Defence in depth: the panel hides «حذف از فهرست» while a job runs, but a
      // stale panel or a race could still ask. Deleting a running record would
      // strand the offscreen download — the bytes land on disk with no row left
      // to show them — so the request is refused until the job is stopped.
      listJobs()
        .then((jobs) => {
          const existing = jobs[String(msg.jobId)];
          if (existing && RUNNING_STATES.includes(existing.state)) return { refused: true };
          return removeRefererRule(msg.jobId)
            .then(() =>
              withJobs((jobs) => {
                const id = String(msg.jobId);
                delete jobs[id];
                return [id];
              })
            )
            .then((dropped) => removeJobFiles(dropped))
            .then(() => ({}));
        })
        .then((res) => {
          if (res && res.refused) {
            reply({ ok: false, error: "این دانلود در جریان است؛ اول متوقفش کنید." });
            return;
          }
          broadcast({ type: "JOBS_CHANGED" });
          reply({ ok: true });
        })
        .catch((e) => reply({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    case "CLEAR_HISTORY": {
      withJobs((jobs) => {
        const dropped = [];
        for (const j of Object.values(jobs)) {
          if (FINISHED_STATES.includes(j.state)) {
            dropped.push(j.id);
            delete jobs[j.id];
          }
        }
        return dropped;
      })
        .then((dropped) => removeJobFiles(dropped))
        .then(() => {
          broadcast({ type: "JOBS_CHANGED" });
          reply({ ok: true });
        })
        .catch((e) => reply({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    // ---- on-page overlay ------------------------------------------------
    // The floating buttons on the page are a convenience, not the panel: they
    // resolve the media the page is actually playing (a `blob:` player such as
    // YouTube's included) and hand the ordinary engine a job, so the download
    // behaves exactly like one started from the panel.
    case "OVERLAY_DOWNLOAD": {
      overlayDownload(senderTab, msg, frameId)
        .then((r) => reply(r),
        (e) => reply({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    case "CAPTURE_START": {
      captureStart(senderTab, msg)
        .then((r) => reply(r), (e) => reply({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    case "CAPTURE_CHUNK": {
      captureChunk(msg)
        .then((r) => reply(r || { ok: false, error: "no response" }), (e) => reply({ ok: false, error: String(e) }));
      return true;
    }

    case "CAPTURE_ABORT": {
      captureAbort(msg)
        .then(() => reply({ ok: true }), (e) => reply({ ok: false, error: String(e) }));
      return true;
    }

    case "CAPTURE_CLOSE": {
      captureClose(msg)
        .then((r) => reply(r), (e) => reply({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    // ---- offscreen -> service worker -------------------------------------
    case "OFFSCREEN_READY": {
      reconcileJobs().catch(() => {});
      sweepFiles().catch(() => {});
      reply({ ok: true });
      return true;
    }

    case "JOB_PROGRESS": {
      handleProgress(msg).then(
        () => reply({ ok: true }),
        () => reply({ ok: false })
      );
      return true;
    }

    case "JOB_SEGMENT_DONE": {
      // Video and audio are two independent index spaces. Writing both into one
      // map meant an audio index N overwrote the video index N, so a resumed
      // split-audio job fetched the wrong segments — and audio resume was always
      // empty because nothing ever wrote `audioSegments` at all.
      //
      // The map is persisted for every segment (resume correctness), but the
      // broadcast is not: the throttled JOB_PROGRESS tick already repaints the
      // panel, and broadcasting here doubled the message/render traffic per
      // segment. Only the first segment of a job broadcasts, so progress shows
      // immediately on a slow start.
      const track = msg.track === "audio" ? "audioSegments" : "segments";
      updateJob(msg.jobId, (j) => {
        if (FINISHED_STATES.includes(j.state)) return j;
        return {
        ...j,
        [track]: { ...(j[track] || {}), [msg.index]: { done: true, at: Date.now() } },
        progress: {
          ...j.progress,
          segmentsDone: msg.segmentsDone,
          segmentsTotal: msg.segmentsTotal,
          percent:
            msg.segmentsTotal > 0 ? Math.min(100, Math.round((msg.segmentsDone / msg.segmentsTotal) * 100)) : 0,
        },
        };
      }).then(
        (updated) => {
          const count = Object.keys((updated && updated[track]) || {}).length;
          if (count <= 1 || msg.segmentsDone === msg.segmentsTotal) {
            broadcast({ type: "JOB_UPDATED", jobId: msg.jobId });
          }
          reply({ ok: true });
        },
        () => reply({ ok: false })
      );
      return true;
    }

    case "JOB_READY_TO_SAVE": {
      saveFromOffscreen(msg).then(
        (id) => reply({ ok: true, downloadId: id }),
        async (e) => {
          await updateJob(msg.jobId, (j) =>
            applyState(j, STATE.FAILED, {
              error: { code: ERROR.UNSUPPORTED_FORMAT, message: `could not save: ${(e && e.message) || e}` },
              note: "could not hand the file to the browser",
            })
          );
          broadcast({ type: "JOB_UPDATED", jobId: msg.jobId });
          reply({ ok: false, error: String(e) });
        }
      );
      return true;
    }

    // The offscreen document tells us a job has ended so its DNR rule can be
    // removed. Nothing else to persist: JOB_PROGRESS already carried the state.
    case "JOB_ENDED": {
      removeRefererRule(msg.jobId).then(
        () => reply({ ok: true }),
        () => reply({ ok: false })
      );
      return true;
    }

    default:
      return false;
  }
});

/** Attach a DRM reason to the matching item, or to every item in the tab. */
async function markDrm(tabId, msg) {
  return withScanLock(tabId, async () => {
    const scan = await readScan(tabId);
    const normalized = msg.url ? normalizeUrl(msg.url) : "";
    let touched = false;
    for (const item of scan.items) {
      if (normalized && item.normalized !== normalized) continue;
      item.drm = { code: ERROR.DRM, message: `unsupported: DRM (${msg.reason})`, reason: msg.reason };
      item.status = "unsupported";
      touched = true;
    }
    if (touched) await writeScan(tabId, scan);
  });
}

// ---------------------------------------------------------------------------
// Startup / install / wake
// ---------------------------------------------------------------------------

async function boot() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch {
    /* older builds */
  }
  setupContextMenu();
  await reconcileJobs().catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
  boot();
});

chrome.runtime.onStartup.addListener(() => {
  boot().then(() => ensureOffscreen().catch(() => {}));
});

// Chrome re-runs this module body on every service-worker start, so a plain
// call here is the "every wake-up" reconciliation.
boot();

// ---------------------------------------------------------------------------
// Context menu
// ---------------------------------------------------------------------------

const MENU_ID = "np-vg-open-panel";

function setupContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Open the Magpie panel",
      contexts: ["page", "video", "audio", "link"],
    });
  });
}

chrome.contextMenus.onClicked.addListener(async (_info, tab) => {
  if (!tab) return;
  try {
    await chrome.sidePanel.open({ tabId: tab.id });
  } catch {
    /* sidePanel.open needs a user gesture; this click is one */
  }
});
