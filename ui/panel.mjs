/**
 * ui/panel.mjs — the side-panel controller.
 *
 * Designed by NerdyPrince.
 *
 * The panel owns no state. Every fact on screen comes from `chrome.storage`
 * (the scan lives in `session`, jobs and settings in `local`) and every action is
 * a message to the service worker. That is what lets the panel be closed at any
 * moment mid-download and reopened with nothing lost — the worker keeps going,
 * the panel is only a view.
 *
 * Two previews, deliberately different things:
 *
 *   - the peek window (`.peek`, a 96x54 tile inside a row that grows to
 *     224x126 while it is open): muted, opened by hover intent on the row and
 *     closed after the pointer has left it for a moment. It answers "is this
 *     the right video?" with moving pictures instead of a thumbnail, so it
 *     fetches the first seconds locally rather than handing the remote URL to a
 *     `<video>` — that is what makes it work on sites whose segments are
 *     protected by cookies or a referer check.
 *   - the screening room (`#preview`): the full player from `player.mjs`,
 *     mounted into `#preview-stage`. This file only feeds it a source
 *     descriptor and closes it.
 *
 * Rendering is incremental: rows are cached by key and only the fields whose
 * value actually changed are written. A `JOB_PROGRESS` tick therefore never
 * destroys a hover-preview video, never restarts a rail animation and never
 * steals focus from the variant select.
 */

import { createPlayer } from "./player.mjs";
import { parsePlaylist, isAudioRenditionUrl } from "../core/hls.mjs";
import { KIND, classify, extOf, isAudioOnlyExt } from "../core/classify.mjs";
import { grabFrame, sceneTimes } from "./frames.mjs";

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** OPFS root the offscreen document writes finished files into. */
const OPFS_ROOT = "magpie";
/** Above this many segments the job rail switches from ticks to a plain fill. */
const TICK_LIMIT = 64;
/** Hover intent before the peek window opens. Long enough that a pointer
 *  crossing the list on its way somewhere else does not start a download, short
 *  enough that a deliberate stop feels immediate. */
const PEEK_DELAY_MS = 200;
/** Leaving the row does not kill the window instantly: the pointer may be on
 *  its way to the download button, or back. */
const PEEK_GRACE_MS = 180;
/** How much of a remote stream the peek is allowed to pull into the panel. A
 *  direct file larger than this plays from its own URL instead of a truncated
 *  copy; segments are small enough that the cap only ever bites on a monster. */
const PEEK_MAX_BYTES = 8 * 1024 * 1024;
/** A direct file is previewed from its HEAD only — a few seconds' worth, fetched
 *  with one Range request — so a hover never pulls a gigabyte across the wire.
 *  The element plays that small head; the site's own URL is the fallback when
 *  the head cannot decode on its own (an MP4 with its `moov` at the end). */
const PEEK_HEAD_BYTES = 3 * 1024 * 1024;
/** Media-playlist segments kept as a straight head when a montage is not wanted
 *  (the row thumbnail, or a live window): enough to feel like video. */
const PEEK_SEGMENTS = 2;
/** How many short, evenly spaced scenes the hover preview stitches into its
 *  montage — "what does this video contain?" instead of "how does it start?".
 *  Each scene is one segment, so the whole montage is a handful of small
 *  requests rather than the whole file. */
const MONTAGE_SCENES = 4;
/** A row is withheld until its preview image exists. This is the backstop that
 *  gives up on a picture that never arrives: the row is then parked on the
 *  "unavailable" shelf rather than hidden forever. It is slightly longer than
 *  the grab's own deadline so a running grab parks itself with the real reason
 *  instead of being moved mid-flight. */
const PREVIEW_GATE_MS = 8500;
/** Deadline for one thumbnail grab, including localizing a remote playlist.
 *  A grab that cannot produce a frame in this window is abandoned so the next
 *  queued item can start. */
const THUMB_GRAB_MS = 8000;
/** How many times a parked (preview-failed) source is re-grabbed before it is
 *  left alone: enough to notice a URL that came back to life, few enough never
 *  to hammer a genuinely dead one. */
const PREVIEW_MAX_ATTEMPTS = 3;
/** The peek is the row's own thumbnail; closing clears the CSS classes only. */
/** Coalesce bursts of job broadcasts into one paint. */
const JOBS_REFRESH_MS = 120;
/** Upper bound on how long a storage-driven repaint may wait for a frame. */
const PAINT_FALLBACK_MS = 250;
/** A rescan should read as work, not as a flicker, even when it is instant. */
const SCAN_BUSY_FLOOR_MS = 500;
/** Send settings only after the user stops dragging. */
const SETTINGS_DEBOUNCE_MS = 400;
/** Finished rows that stay in the list before the rest fold into history. */
const HISTORY_KEEP = 6;

const FA_DIGITS = new Intl.NumberFormat("fa-IR");

// ---------------------------------------------------------------------------
// Copy — one dictionary, Persian first, technical values left in Latin
// ---------------------------------------------------------------------------

const STR = {
  scanBusy: "در حال اسکن دوباره…",
  scanNothing: "چیزی پیدا نشد",
  scanNoTab: "برگهای برای خواندن نیست",
  found: (n) => `${FA_DIGITS.format(n)} منبع در این صفحه`,
  /** Everything listable is on the unavailable shelf rather than the main list. */
  foundAllUnavailable: (n) => `${FA_DIGITS.format(n)} منبع ناموجود در این صفحه`,
  /** Detected, but the page has not revealed a fetchable address yet. */
  scanPending: (n) => `${FA_DIGITS.format(n)} پخش‌کننده پیدا شد · در انتظار نشانی`,
  /** Detected with an address, but its preview picture is still being fetched. */
  scanPreparing: (n) => `${FA_DIGITS.format(n)} ویدیو پیدا شد · در حال آماده‌سازی پیش‌نمایش`,

  /** The empty list, said honestly: a blob player is present but has no address. */
  itemsPendingTitle: "ویدیو هست، نشانی هنوز نه",
  itemsPendingBody:
    "این صفحه پخش‌کننده دارد اما نشانی خودِ فایل را هنوز پنهان نگه داشته است. " +
    "به‌محض اینکه ویدیو را پخش کنی، همین‌جا با پیش‌نمایش و دانلود ظاهر می‌شود.",

  engineIdle: "آماده · منتظر دستور",
  engineBusy: (n) => `${FA_DIGITS.format(n)} دانلود در جریان`,
  engineFailed: "آخرین دانلود ناموفق بود",
  engineDone: "آماده · آخرین دانلود کامل شد",
  engineNoTab: "برای این پنجره چیزی برای اسکن نیست",

  untitled: "ویدیوی بدون عنوان",
  ready: "آماده",
  live: "زنده",
  audio: "صدا",
  unknownQuality: "نامشخص",
  hiddenSource: "منبع پنهان",
  drmTag: "DRM",
  gone: "در دسترس نیست",
  goneNote: "این نشانی دیگر پاسخ نمی‌دهد یا حذف شده است.",
  goneBadge: "ناموجود",

  oops: "انجام نشد؛ یک‌بار دیگر تلاش کن.",

  drmBlocked: "این جریان با DRM رمزگذاری شده و قابل دانلود نیست.",
  drmShort: "DRM مانع دانلود است.",
  placeholderNote: "نشانی این منبع در صفحه پنهان است؛ برای دیدنش یک‌بار پخشش کن.",
  liveNote: "پخش زندهٔ HLS · با «ضبط زنده» ذخیره می‌شود.",
  liveDownload: "برای پخش زنده از «ضبط زنده» استفاده کن.",
  variantFailed: "خواندن فهرست کیفیت‌ها ممکن نشد؛ دانلود با کیفیت پیش‌فرض انجام می‌شود.",
  noUrl: "نشانی قابل استفاده‌ای برای این مورد پیدا نشد.",
  downloadHint: "دانلود از همین کیفیت انتخابی",

  prepLoading: "در حال آماده‌سازی…",
  prepFromFile: "پخش از فایل ذخیره‌شده",
  prepNetwork: "پخش از شبکه",
  hlsMissing: "موتور پخش HLS در دسترس نیست.",
  dashNoPreview: "پخش زندهٔ DASH در این پنل پیش‌نمایش ندارد؛ دانلود آن انجام می‌شود.",
  tsNoPreview: "فایل خام TS در پنل پخش نمی‌شود؛ آن را دانلود کن.",
  fileMissing: "فایل این دانلود در دسترس نیست؛ نسخهٔ شبکه امتحان شد.",
  previewFailed: "پیش‌نمایش این مورد باز نشد.",
  previewLive: "ضبط زنده در جریان",

  jobQueued: "در نوبت",
  jobResolving: "تحلیل",
  jobDownloading: "دانلود",
  jobVerifying: "بررسی",
  jobFinalizing: "پایان",
  jobDone: "کامل",
  jobPaused: "متوقف",
  jobFailed: "ناموفق",
  jobInterrupted: "نیمه‌تمام",
  jobUnsupported: "پشتیبانی نمی‌شود",
  jobLive: "ضبط زنده",
  jobLiveDone: "ضبط شد",
  jobRecovering: "بازیابی نشانی",

  actOpen: "پخش",
  actReveal: "نمایش فایل",
  actRetry: "تلاش دوباره",
  actRemove: "حذف از فهرست",
  actPreview: "پیش‌نمایش",
  actStop: "پایان ضبط",
  actPause: "توقف",
  actPauseHint: "توقف موقت؛ «ادامه» از همان قطعه دنبال میکند.",
  actStopping: "در حال بستهشدن...",
  actStoppingHint: "قطعهها نوشته شدند؛ فایل کمی بعد ذخیره میشود.",

  historyShow: (n) => `تاریخچه (${FA_DIGITS.format(n)})`,
  historyHide: "بستن تاریخچه",

  unavailable: "ناموجود",
  unavailableShow: (n) => `ناموجود (${FA_DIGITS.format(n)})`,
  unavailableHide: "ناموجود · نمایش",
  unavailableDivider: (n) => `${FA_DIGITS.format(n)} منبع ناموجود · پیش‌نمایششان آماده نشد`,

  pausedNote: "با دستور تو متوقف شد؛ «ادامه» از همان قطعه دنبال می‌کند.",
  interruptedNote: "پنل یا مرورگر بسته شد. «ادامه» کار را از سر می‌گیرد.",
  failedRetry: "«تلاش دوباره» از همان نقطه ادامه می‌دهد.",
  recoveringNote: "نشانی منقضی شده بود؛ نشانی تازه گرفته می‌شود و از همان قطعه ادامه می‌دهد.",
  mergeSkippedNote: "صدای جداگانه در فایل نهایی ادغام نشد (خروجی MPEG-TS).",
  mergeFailedNote: "ادغام صدا ناموفق بود؛ ویدیو سالم ذخیره شد.",
  liveSaved: (s) => `ضبط زنده ذخیره شد · ${s}`,
  liveRecording: (s) => `در حال ضبط · ${s}`,
  liveStopping: "ضبط تمام شد؛ فایل در حال بسته‌شدن است…",
  liveNoResume: "این ضبط زنده قابل ادامه نیست؛ یک ضبط تازه شروع کن.",
};

/** Persian one-liners for the error taxonomy in `core/job.mjs`. */
const ERR_FA = {
  HTTP_403: "سرور اجازهٔ دانلود نداد (۴۰۳) — نشست یا Referer سایت لازم است.",
  HTTP_404: "نشانی منبع پیدا نشد (۴۰۴)؛ ممکن است پیوند منقضی شده باشد.",
  HTTP_429: "سرور تعداد درخواست‌ها را محدود کرده (۴۲۹)؛ کمی بعد دوباره تلاش کن.",
  HTTP_500: "سرور خطای داخلی داد (۵۰۰).",
  TIMEOUT: "سرور به‌موقع پاسخ نداد.",
  SEGMENT_MISSING: "یکی از قطعه‌های ویدیو در سرور نبود.",
  KEY_FETCH_FAILED: "کلید رمزگشایی HLS به دست نیامد.",
  VERIFY_FAILED: "فایل دانلود شد اما سالم نبود و دور ریخته شد.",
  DRM: "جریان رمزگذاری‌شده (DRM) قابل دانلود نیست.",
  LIVE: "منبع پخش زنده است؛ برای ذخیره از «ضبط زنده» استفاده کن.",
  UNSUPPORTED_FORMAT: "این قالب پشتیبانی نمی‌شود.",
  RANGE_MISMATCH: "سرور محدودهٔ بایت درخواستی را درست برنگرداند.",
  NETWORK: "ارتباط با سرور قطع شد.",
  CANCELLED: "با دستور تو متوقف شد.",
};

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

const el = {
  items: $("items"),
  itemsEmpty: $("items-empty"),
  unavailableToggle: $("unavailable-toggle"),
  jobs: $("jobs"),
  jobsEmpty: $("jobs-empty"),
  tplItem: $("tpl-item"),
  tplJob: $("tpl-job"),
  scanSummary: $("scan-summary"),
  tabNote: $("tab-note"),
  engineStatus: $("engine-status"),
  refresh: $("refresh"),
  settingsToggle: $("settings-toggle"),
  settings: $("settings"),
  subfolder: $("subfolder"),
  concurrency: $("concurrency"),
  concurrencyOut: $("concurrency-out"),
  liveCap: $("live-cap"),
  localExceptions: $("local-exceptions"),
  networkStatus: $("network-status"),
  clearHistory: $("clear-history"),
  historyToggle: $("history-toggle"),
  preview: $("preview"),
  previewStage: $("preview-stage"),
  previewTitle: $("preview-title"),
  previewNote: $("preview-note"),
  previewMsg: $("preview-msg"),
  previewClose: $("preview-close"),
};

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let tabId = -1;
let tabTitle = "";
// The side panel belongs to a window, not to a tab: without following the
// active tab it keeps showing whatever page was open when it was first drawn.
let windowId = -1;
let tabPinned = false;
let scanItems = [];
/** How many sources the scan knows about that are not rows yet (a `blob:`
 *  MediaSource player whose real stream has not been fetched). They are counted
 *  so the panel can say "detected, waiting" instead of pretending the page is
 *  empty — and never drawn as rows. */
let scanPending = 0;
/** How many listable sources are withheld because their preview picture is still
 *  being fetched. Counted separately so the summary can say "preparing" rather
 *  than "waiting for an address". */
let scanPreparing = 0;
let jobs = [];
let settings = { subfolder: "Magpie", concurrency: 4, liveMaxSec: 0, localExceptions: [] };
let scanReqSeq = 0;
let jobsReqSeq = 0;
let jobsBootstrapped = false;
let lastScanVersion = "";
let lastScanTab = -1;

let scanBusy = false;
let scanBusyAt = 0;
let scanBusyTimer = 0;
let settingsTimer = 0;
let jobsTimer = 0;
let jobsFrame = 0;
let jobsFallback = 0;

const variantCache = new Map();
const variantQueue = [];
let variantPump = 0;

const itemRows = new Map();
const jobRows = new Map();

/** Coalesces a burst of scan updates into a single render. */
let itemsFrame = 0;
let itemsFallback = 0;

/** The id of the divider row that separates the live list from the parked
 *  shelf. It is not an item, but it lives in the same <ul> so ordering stays
 *  trivial and the DOM order matches what the eye reads. */
const DIVIDER_KEY = "__np_aside_divider__";

/** Whether the finished-download history is unfolded. Persisted with settings. */
let historyOpen = false;

/** Whether the "unavailable" shelf (preview-failed or dead sources) is
 *  unfolded. Folded by default: the eye should start on the usable list. */
let asideOpen = false;
/** The reused divider row (live list | unavailable shelf) and its two parts. A
 *  single node is reused so the fold the user chose survives every repaint. */
let dividerEl = null;
let dividerRefs = null;

let activeRow = null;
let scanTextNode = null;

/** The one hover preview that may exist at a time. */
const peek = {
  row: null,
  timer: 0,
  grace: 0,
  hls: null,
  media: null,
  urls: [],
  token: 0,
  /** True once the peek has fallen back to the remote URL, so it cannot loop. */
  remote: false,
  /** True when the window is playing the WHOLE video (after a click) rather than
   *  the short multi-scene montage. */
  full: false,
  /** True once a frame has actually started. */
  playing: false,
  ctrl: null,
};

/** The screening room. */
let player = null;
let playerLive = false;
let previewOpen = false;
let previewSeq = 0;
let previewUrls = [];
let previewReturnFocus = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// The extension was reloaded/updated while this panel page stayed open: every
// chrome.* call now throws "Extension context invalidated". Reporting that raw
// English exception in the status bar confused the user; map it once to a
// clear instruction and stop pretending the panel still works.
const INVALIDATED_RE = /extension context invalidated|context invalidated/i;
const CONTEXT_LOST_MSG = "اکستنشن به‌روزرسانی شد؛ این پنجره را ببند و دوباره باز کن";

let contextLost = false;
function noteContextLost() {
  if (contextLost) return;
  contextLost = true;
  try {
    peekStop();
    closePreview();
  } catch {
    /* ignore */
  }
  document.body.classList.add("is-stale");
  setText(el.engineStatus, CONTEXT_LOST_MSG);
}

function contextAlive() {
  if (contextLost) return false;
  try {
    return !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);
  } catch {
    return false;
  }
}

function send(message) {
  return new Promise((resolve) => {
    if (!contextAlive()) {
      resolve({ ok: false, invalidated: true, error: CONTEXT_LOST_MSG });
      return;
    }
    try {
      chrome.runtime.sendMessage(message, (reply) => {
        let err = null;
        try {
          err = chrome.runtime.lastError;
        } catch (e) {
          err = e;
        }
        if (err) {
          const text = (err && err.message) || String(err);
          if (INVALIDATED_RE.test(text)) {
            noteContextLost();
            resolve({ ok: false, invalidated: true, error: CONTEXT_LOST_MSG });
            return;
          }
          resolve({ ok: false, error: text });
          return;
        }
        resolve(reply === undefined ? { ok: false, error: "no response" } : reply);
      });
    } catch (e) {
      const text = (e && e.message) || String(e);
      if (INVALIDATED_RE.test(text)) {
        noteContextLost();
        resolve({ ok: false, invalidated: true, error: CONTEXT_LOST_MSG });
        return;
      }
      resolve({ ok: false, error: text });
    }
  });
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v) => (typeof v === "string" ? v : "");
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function setText(node, value) {
  const next = value == null ? "" : String(value);
  if (node && node.textContent !== next) node.textContent = next;
}

function setHidden(node, hidden) {
  if (!node) return;
  if (node.hidden !== !!hidden) node.hidden = !!hidden;
}

function setAttr(node, name, value) {
  if (!node) return;
  const next = value == null ? "" : String(value);
  if (node.getAttribute(name) !== next) node.setAttribute(name, next);
}

function setTitle(node, value) {
  if (!node) return;
  const next = value == null ? "" : String(value);
  if (node.title !== next) node.title = next;
}

function tryDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return value;
  }
}

function pathOf(url) {
  try {
    return new URL(url, "https://local.invalid/").pathname;
  } catch (e) {
    return String(url || "").split(/[?#]/)[0];
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch (e) {
    return "";
  }
}

function fileNameOf(url) {
  const path = pathOf(url);
  const last = path.slice(path.lastIndexOf("/") + 1);
  return last ? tryDecode(last) : "";
}

/** Latin readouts: sizes, timecodes, rates. Never Persian digits. */
function fmtBytes(value) {
  let n = num(value);
  if (n <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  const digits = n < 10 && i > 0 ? 1 : 0;
  return `${n.toFixed(digits)} ${units[i]}`;
}

function fmtDuration(value) {
  let sec = Math.round(num(value));
  if (!(sec > 0)) return "";
  const h = Math.floor(sec / 3600);
  sec -= h * 3600;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  const pad = (x) => String(x).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function fmtSpeed(value) {
  const text = fmtBytes(value);
  return text ? `${text}/s` : "";
}

function mimeShort(item) {
  const raw = str(item.mime) || str(item.contentType);
  if (!raw) return "";
  const sub = raw.split(";")[0].split("/").pop();
  return sub.replace(/^x-/, "").replace(/\+.*$/, "");
}

// ---------------------------------------------------------------------------
// Classification helpers (the panel only reads; `core/classify.mjs` decides)
// ---------------------------------------------------------------------------

function isM3u8(url) {
  return extOf(url) === "m3u8";
}

function isDashUrl(url) {
  const ext = extOf(url);
  return ext === "mpd" || /\.mpd(?:[?#]|$)/i.test(String(url || ""));
}

function kindOf(item) {
  if (!item) return "unknown";
  if (item.drm) return "drm";
  if (item.placeholder || !item.url) return "hidden";
  const verdict = classify({ url: item.url, contentType: str(item.mime) || str(item.contentType) });
  if (verdict.kind === KIND.HLS || isM3u8(item.url)) return "hls";
  if (verdict.kind === KIND.DASH || isDashUrl(item.url)) return "dash";
  if (verdict.kind === KIND.DIRECT) {
    return item.audioOnly || isAudioOnlyExt(extOf(item.url)) ? "audio" : "direct";
  }
  return "unknown";
}

function kindTag(item) {
  const kind = kindOf(item);
  if (kind === "hidden" || kind === "unknown") return "";
  if (kind === "hls") return "HLS";
  if (kind === "dash") return "DASH";
  if (kind === "drm") return "DRM";
  const ext = extOf(item.url);
  return ext ? ext.toUpperCase() : mimeShort(item).toUpperCase();
}

function isPlaylistItem(item) {
  return kindOf(item) === "hls";
}

/**
 * Should this scan item become a row?
 *
 * The rule is the user's own: a source is listed at the moment it is actually
 * usable — playable, previewable, downloadable — and never before. In practice
 * that means it must carry a real address to fetch.
 *
 * The case this exists for is a `blob:` MediaSource player (Twitter/X, and every
 * other MSE facade). The content script reports the blob so the worker knows a
 * player exists, and that becomes a `placeholder` item with no `url`. It is kept
 * in the scan — the real media URL replaces it the instant the page fetches it —
 * but it is deliberately NOT a row: a row with no address can only offer a
 * disabled Preview and a disabled Download, which is exactly the "videos appear
 * before they can be used" the user asked us to stop doing. When the page does
 * fetch the real stream, `addDetected` retires the placeholder and this item
 * arrives with a URL, so the row appears then, ready to work.
 *
 * DRM is the one deliberate exception: it does have a URL, it is genuinely on
 * the page, and the row exists to say *why* it cannot be saved.
 */

/** Shared long numeric media id (Twitter's amplify_video id, etc.). */
function sharedMediaId(a, b) {
  const ia = String(a || "").match(/\d{8,}/g) || [];
  for (const t of ia) if (String(b || "").includes(t)) return true;
  return false;
}

/** Directory of a URL's path, with trailing slash. */
function urlDir(url) {
  try {
    const u = new URL(url, "https://local.invalid/");
    return `${u.origin}${u.pathname.replace(/\/[^/]*$/, "/")}`;
  } catch {
    return "";
  }
}

/**
 * Is there a non-audio HLS playlist in the scan that is this rendition's full
 * video (same media id or an ancestor directory)?
 */
function hasNonAudioPlaylistSibling(item) {
  if (!item || !item.url) return false;
  const dir = urlDir(item.url);
  for (const other of scanItems) {
    if (!other || other === item || other.placeholder || !other.url) continue;
    if (other.kind !== KIND.HLS) continue;
    if (other.audioOnly || other.audioRendition || isAudioRenditionUrl(other.url)) continue;
    const od = urlDir(other.url);
    if (sharedMediaId(item.url, other.url)) return true;
    // Same folder (`master.m3u8` + `audio.m3u8`) or an ancestor folder
    // (`/video/` beside `/audio/`) both mean the full video playlist is here.
    if (od && dir && (dir === od || dir.startsWith(od))) return true;
  }
  return false;
}

/** Is there a non-audio HLS playlist in an ancestor folder of this playlist? */
function hasMasterAncestorPlaylist(item) {
  if (!item || !item.url) return false;
  const dir = urlDir(item.url);
  if (!dir) return false;
  for (const other of scanItems) {
    if (!other || other === item || other.placeholder || !other.url) continue;
    if (other.kind !== KIND.HLS) continue;
    if (other.audioOnly || other.audioRendition || isAudioRenditionUrl(other.url)) continue;
    const od = urlDir(other.url);
    if (!od || od === dir) continue;
    // Ancestor directory (the master lives at a shallower path) and same host.
    if (dir.startsWith(od)) return true;
  }
  return false;
}

/** A sibling master/index manifest in the same folder takes precedence over child playlists. */
function hasMasterSiblingPlaylist(item) {
  if (!item || !item.url) return false;
  const dir = urlDir(item.url);
  const name = fileNameOf(item.url).toLowerCase();
  const looksChild = /^(video|audio|stream|low|mid|high|v0|v1|v2)\b/i.test(name) || /\b(video|audio)\b/i.test(name);
  if (!looksChild) return false;
  for (const other of scanItems) {
    if (!other || other === item || other.placeholder || !other.url) continue;
    if (other.kind !== KIND.HLS) continue;
    if (other.audioOnly || other.audioRendition || isAudioRenditionUrl(other.url)) continue;
    if (urlDir(other.url) !== dir) continue;
    const on = fileNameOf(other.url).toLowerCase();
    if (/^(master|index|manifest)\.m3u8$/.test(on)) return true;
  }
  return false;
}

function visibleItem(item) {
  if (!item || typeof item !== "object") return false;
  // A `blob:` MSE player is never a row: it has no address, so no Preview and
  // no Download. It stays in the scan (so the real URL replaces it the moment
  // the page fetches it)) but it never reaches the list.
  if (item.placeholder) return false;
  if (!str(item.url)) return false;
  // A playlist that is a CHILD of a master already listed (a demuxed audio
  // rendition, an alternate video variant) is never its own row: the master is
  // the video, and listing its parts separately is the "one video shows up as
  // two" bug. `applyVariants` fills this set as it learns a master's children.
  if (childPlaylistUrls.has(item.url) || (item.normalized && childPlaylistUrls.has(item.normalized))) return false;
  // A child playlist under a master already listed in the same stream group
  // (e.g. /hls_split/video.m3u8 beside /hls_split/master.m3u8) is never its own
  // row, even before LIST_VARIANTS finishes its async fetch.
  if (kindOf(item) === "hls" && (hasMasterAncestorPlaylist(item) || hasMasterSiblingPlaylist(item))) return false;
  // Demuxed audio rendition playlists (`/pl/mp4a/...`, `audio.m3u8`, ...) are
  // halves of a video, not a video: hide them as their own rows whenever a
  // non-audio HLS playlist from the same stream group is in the scan. If the
  // audio playlist is genuinely the only stream on the page, keep it (labelled
  // audio via kindOf) so a standalone audio stream is still downloadable.
  if (item.audioRendition || isAudioRenditionUrl(item.url)) {
    if (hasNonAudioPlaylistSibling(item)) return false;
  }
  // An address we could not classify is shown only when it carries a DRM
  // verdict, where the row's whole job is to explain the refusal; an
  // extension-less or unrecognised URL is otherwise noise.
  if (item.kind === "unresolved") return !!item.drm;
  return true;
}

/**
 * HLS master playlists whose children have already been suppressed once, and the
 * child URLs themselves. A master is only ever resolved once, so the extra
 * request this costs is bounded by the number of masters on the page.
 */
const suppressedMasters = new Set();
const childPlaylistUrls = new Set();

/**
 * A "media group" key for a direct file: the page's own id for the video, taken
 * from a query parameter that names it (`id`, `v`, `video`, `videoId`, ...).
 *
 * YouTube and every googlevideo-shaped player publish the SAME video as two
 * separate files — a video-only stream and an audio-only stream whose URLs
 * differ only in `mime=` but share `id=<videoId>`. Listing both is the "one
 * video shows up as two" bug; this key is what lets the panel pair them and show
 * only the video. It is deliberately conservative: a key is only produced when a
 * long, opaque-looking value is present, so two unrelated files are never merged
 * on a coincidental `?v=1`.
 */
const GROUP_ID_PARAMS = ["id", "v", "video", "videoid", "video_id", "mediaid", "media_id", "clip", "clipid"];
function mediaGroupKey(url) {
  try {
    const u = new URL(url, "https://local.invalid/");
    for (const name of GROUP_ID_PARAMS) {
      const value = u.searchParams.get(name);
      if (value && value.length >= 8 && /^[A-Za-z0-9_-]+$/.test(value)) {
        return `${u.hostname.replace(/^www\./i, "")}|${name}|${value}`;
      }
    }
  } catch (e) {
    /* not a URL */
  }
  return "";
}

/**
 * Audio-only items that duplicate a video the list already has. Computed on
 * every render from the current scan: an audio-only direct file is hidden when a
 * non-audio item shares its media-group key. This is the YouTube/googlevideo
 * shape, where the video and the audio are two files of one video.
 */
function duplicatedAudioKeys() {
  const videoKeys = new Map(); // groupKey -> item
  for (const item of scanItems) {
    if (!visibleItem(item)) continue;
    if (item.audioOnly || kindOf(item) === "audio") continue;
    const key = mediaGroupKey(item.url);
    if (key && !videoKeys.has(key)) videoKeys.set(key, item);
  }
  const out = new Set();
  for (const item of scanItems) {
    if (!visibleItem(item)) continue;
    if (!(item.audioOnly || kindOf(item) === "audio")) continue;
    const key = mediaGroupKey(item.url);
    if (key && videoKeys.has(key)) out.add(itemKey(item));
  }
  return out;
}

function itemKey(item) {
  return str(item.id) || str(item.normalized) || str(item.url) || `anon_${str(item.discoveredAt)}`;
}

function itemTitle(item) {
  const own = str(item.title).trim();
  if (own) return own;
  const file = fileNameOf(item.url);
  if (file) return file;
  const host = hostOf(item.url);
  return host || STR.untitled;
}

// ---------------------------------------------------------------------------
// Scan summary — the pip element must survive every text update
// ---------------------------------------------------------------------------

function scanText() {
  const box = el.scanSummary;
  if (!box) return null;
  for (const node of box.childNodes) {
    if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim()) return node;
  }
  if (scanTextNode && scanTextNode.parentNode === box) return scanTextNode;
  const created = document.createTextNode("");
  box.appendChild(created);
  return created;
}

function setScanLabel(text) {
  const node = scanText();
  if (!node) return;
  scanTextNode = node;
  if (node.nodeValue !== text) node.nodeValue = text;
}

function renderSummary() {
  const count = scanItems.filter(visibleItem).filter((item) => !itemOnShelf(item) && visibleReady(item)).length;
  const shelf = scanItems.filter(visibleItem).filter(itemOnShelf).length;
  let label;
  if (tabId < 0) label = STR.scanNoTab;
  else if (scanBusy) label = STR.scanBusy;
  else if (count > 0) label = STR.found(count);
  // Everything found is unavailable (preview not ready, or the address is dead):
  // they are on the shelf below, not hidden. Say so, so a full-looking page is
  // not mistaken for empty.
  else if (shelf > 0) {
    // Everything found is on the shelf. If some is only waiting on a preview,
    // say "preparing"; if it is all proven dead, say so plainly.
    label = scanPreparing > 0 ? STR.scanPreparing(scanPreparing) : STR.foundAllUnavailable(shelf);
  }
  // A page whose players only expose `blob:` sources has real videos that are
  // not rows yet. Saying "nothing found" there was simply false: the panel saw
  // them and is waiting for the flow behind them to be visible. The count stays
  // honest — these are not offered, only acknowledged.
  else if (scanPending > 0) label = STR.scanPending(scanPending);
  else label = STR.scanNothing;
  setScanLabel(label);

  const pip = el.scanSummary ? el.scanSummary.querySelector(".scan-pip") : null;
  // The pip is a "we are watching this page" lamp: it only earns its place
  // when there is something to watch or work in flight.
  setHidden(pip, !(scanBusy || count > 0 || scanPending > 0 || shelf > 0 || tabId >= 0));
  el.scanSummary && el.scanSummary.classList.toggle("is-waiting", !count && (scanPending > 0 || shelf > 0));

  setText(el.tabNote, tabId >= 0 && (count + shelf) > 0 ? String(count + shelf) : "");
  setTitle(el.tabNote, tabTitle || "");
}

function renderEngine() {
  if (Date.now() < reportUntil) return;
  const running = jobs.filter((job) => isRunning(job)).length;
  let label;
  if (running > 0) label = STR.engineBusy(running);
  else if (tabId < 0) label = STR.engineNoTab;
  else {
    const newest = jobs.find((job) => job.state === "failed" || job.state === "unsupported");
    const finished = jobs.find((job) => job.state === "done");
    if (newest && (!finished || num(newest.createdAt) > num(finished.createdAt))) label = STR.engineFailed;
    else if (finished) label = STR.engineDone;
    else label = STR.engineIdle;
  }
  setText(el.engineStatus, label);
}

function setScanBusy(on) {
  if (on) {
    scanBusy = true;
    scanBusyAt = Date.now();
    clearTimeout(scanBusyTimer);
    scanBusyTimer = 0;
  } else {
    const held = Date.now() - scanBusyAt;
    if (held < SCAN_BUSY_FLOOR_MS) {
      if (!scanBusyTimer) {
        scanBusyTimer = setTimeout(() => {
          scanBusyTimer = 0;
          scanBusy = false;
          renderSummary();
        }, SCAN_BUSY_FLOOR_MS - held);
      }
    } else {
      scanBusy = false;
    }
  }
  document.body.classList.toggle("is-scanning", scanBusy);
  el.scanSummary && setAttr(el.scanSummary, "aria-busy", scanBusy ? "true" : "false");
  renderSummary();
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

function createItemRow(key) {
  const frag = el.tplItem.content.cloneNode(true);
  const li = frag.querySelector(".item");
  li.dataset.key = key;

  const actions = li.querySelector(".item__actions");
  const downloadBtn = li.querySelector(".download-btn");

  const row = {
    key,
    li,
    item: null,
    /** Which list this row is currently drawn in (the live list or the shelf).
     *  `paintList` moves it between the two without rebuilding the element. */
    container: null,
    refs: {
      thumb: li.querySelector("[data-thumb]"),
      kind: li.querySelector("[data-badge]"),
      res: li.querySelector("[data-res]"),
      proto: li.querySelector("[data-proto]"),
      title: li.querySelector(".item__title"),
      meta: li.querySelector(".item__meta"),
      status: li.querySelector(".item__status"),
      actions,
      variant: li.querySelector(".variant"),
      peek: li.querySelector("[data-peek]"),
      idle: li.querySelector(".peek__idle"),
      poster: li.querySelector("[data-peek-poster]"),
      previewBtn: li.querySelector(".preview-btn"),
      downloadBtn,
      liveBtn: li.querySelector(".live-btn"),
    },
    variantState: "",
    variantResp: null,
    variantQueued: false,
    variantPending: null,
    live: false,
    drmActive: false,
    note: "",
  };

  // Interaction is delegated once to the list — see `bindListEvents`.
  return row;
}

/**
 * Bind the row interaction once, on the list.
 *
 * The old shape bound six pointer/focus listeners plus a click, a keydown and a
 * change handler per row — thousands of closures on a page with hundreds of
 * sources. One listener per event type on `#items` is enough: the row is found
 * from the event target via the `data-key` it already carries.
 */
function bindListEvents() {
  // Bound on the whole views container, not on one list: a row can be moved
  // between the live list and the "unavailable" shelf, and its events must
  // follow it without re-binding. `rowOf` finds its row from the item's own
  // `data-key`, so which list the row lives in is irrelevant.
  const itemsList = document.getElementById("views");
  if (!itemsList) return;

  const rowOf = (event) => {
    const node = event.target && event.target.closest ? event.target.closest(".item") : null;
    return node ? itemRows.get(node.dataset.key) : null;
  };
  const peekTileOf = (event) =>
    event.target.closest && event.target.closest("[data-peek]");

  // `pointerenter` / `pointerleave` do NOT bubble, so a listener on the list
  // only sees them for a descendant row during the CAPTURE phase. They are the
  // honest hover signals — unlike `pointerover`, which also fires for every move
  // between a row's own children — so the peek is opened and closed from them.
  itemsList.addEventListener(
    "pointerenter",
    (event) => {
      const r = rowOf(event);
      if (!r) return;
      peekWant(r);
    },
    true
  );
  itemsList.addEventListener(
    "pointerleave",
    (event) => {
      const r = rowOf(event);
      if (!r) return;
      peekNotePoint(event);
      peekDrop(r);
    },
    true
  );
  // A pointer that arrives on one of the row's real controls is aiming at that
  // control, so the window steps aside — it must never sit over the button the
  // pointer is heading for. The peek slot is exempt: it carries role="button"
  // because it opens the large preview, and hovering it is how the window is
  // summoned in the first place.
  itemsList.addEventListener(
    "pointerover",
    (event) => {
      const r = rowOf(event);
      if (!r) return;
      r.hovered = event.target;
      peekNotePoint(event);
      if (overPeekControl(event.target) && peek.row === r) peekStop();
    },
    true
  );
  itemsList.addEventListener("pointermove", (event) => {
    peekNotePoint(event);
    const r = rowOf(event);
    if (!r || peek.row !== r) return;
    if (!peekInPresence(r, event.clientX, event.clientY)) peekStop();
  });
  itemsList.addEventListener("focusin", (event) => {
    const r = rowOf(event);
    if (!r) return;
    if (overPeekControl(event.target)) {
      if (peek.row === r) peekStop();
    } else {
      peekWant(r);
    }
  });
  itemsList.addEventListener("focusout", (event) => {
    const r = rowOf(event);
    if (!r) return;
    const to = event.relatedTarget;
    if (to && r.li.contains(to)) return;
    peekDrop(r);
  });
  itemsList.addEventListener("click", (event) => {
    const r = rowOf(event);
    if (!r) return;
    if (peekTileOf(event)) {
      // Clicking the living picture opens the full screening room: the small
      // in-place preview is for "is this the right one?", the room is for
      // watching it properly.
      openPreviewFor(r);
      return;
    }
    onItemAction(r, event);
  });
  itemsList.addEventListener("keydown", (event) => {
    const r = rowOf(event);
    if (!r) return;
    if (peekTileOf(event) && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      openPreviewFor(r);
    }
  });
  itemsList.addEventListener("change", (event) => {
    const r = rowOf(event);
    if (!r || !event.target.classList.contains("variant")) return;
    renderItemFrame(r);
    if (peek.row === r) peekRestart();
  });
}

function updateItemRow(row, item) {
  const prev = row.item;
  row.item = item;

  if (prev && prev.url !== item.url) {
    row.variantState = "";
    row.variantResp = null;
    row.variantQueued = false;
    row.variantPending = null;
    row.live = false;
    row.drmActive = false;
    const select = row.refs.variant;
    if (select) {
      select.textContent = "";
      select.hidden = true;
      select.removeAttribute("aria-busy");
    }
  }

  const kind = kindOf(item);
  if (row.li.dataset.kind !== kind) row.li.dataset.kind = kind;

  setText(row.refs.title, itemTitle(item));
  setTitle(row.refs.title, item.url || "");
  // A dead item is struck through, so it is visually unmistakable at a glance.
  const gone = item.status === "gone";
  if (row.li.classList.contains("is-gone") !== gone) row.li.classList.toggle("is-gone", gone);
  // The screening room was opened on a URL that has since died: close it rather
  // than leave a player retrying a 404 behind the list.
  if (gone && activeRow === row && previewOpen) closePreview();
  setText(row.refs.kind, kindTag(item));
  setText(row.refs.proto, isHiddenKind(kind) ? "" : extOf(item.url).toUpperCase());
  setTitle(row.refs.thumb, item.url || hostOf(item.pageUrl));

  renderItemFrame(row);
  renderItemStatus(row);
  renderItemActions(row);
  paintPeekTile(row);
  queueVariants(row);
  queueThumb(item);
}

function isHiddenKind(kind) {
  return kind === "hidden" || kind === "unknown";
}

/** Everything that depends on the selected variant. */
function renderItemFrame(row) {
  const item = row.item;
  if (!item) return;
  const res = resolutionOf(row);
  setText(row.refs.res, res);
  setTitle(row.refs.res, res ? `کیفیت ${res}` : "");
  setHidden(row.refs.res, !res);
  setText(row.refs.meta, metaOf(row));
}

function resolutionOf(row) {
  const chosen = selectedVariant(row.refs.variant);
  const best = row.variantResp ? row.variantResp.best : null;
  const pick = chosen && (chosen.height || chosen.width) ? chosen : best;
  if (pick && num(pick.height) > 0) return `${Math.round(num(pick.height))}p`;
  if (pick && num(pick.width) > 0) return `${Math.round(num(pick.width))}w`;
  const item = row.item;
  if (item && num(item.height) > 0) return `${Math.round(num(item.height))}p`;
  return "";
}

function metaOf(row) {
  const item = row.item;
  const parts = [];
  const host = hostOf(item.url);
  if (host) parts.push(host);
  const mime = mimeShort(item);
  if (mime) parts.push(mime);
  const duration = fmtDuration(item.duration);
  if (duration) parts.push(duration);
  return parts.join(" · ");
}

function makeBadge(text, tone) {
  const badge = document.createElement("span");
  badge.className = `badge ${tone || ""}`.trim();
  badge.textContent = text;
  return badge;
}

function renderItemStatus(row) {
  const box = row.refs.status;
  if (!box) return;
  const item = row.item;
  const verdict = itemVerdict(row, item);
  const signature = `${verdict.text}|${verdict.tone}|${verdict.note}|${item ? item.url : ""}`;
  if (box.dataset.sig === signature) return;
  box.dataset.sig = signature;

  box.textContent = "";
  if (verdict.text) box.appendChild(makeBadge(verdict.text, verdict.tone));
  if (verdict.note) {
    const note = document.createElement("span");
    note.className = "item__meta";
    note.textContent = verdict.note;
    box.appendChild(note);
  }
  setHidden(box, !verdict.text && !verdict.note);
}

function itemVerdict(row, item) {
  if (!item) return { text: "", tone: "", note: "" };
  if (row.drmActive || item.drm) {
    const reason = item.drm && (item.drm.reason || item.drm.code) ? ` (${item.drm.reason || item.drm.code})` : "";
    return { text: STR.drmTag, tone: "is-bad", note: `${STR.drmBlocked}${reason}` };
  }
  if (kindOf(item) === "hidden") {
    return { text: STR.hiddenSource, tone: "is-info", note: str(item.note) || STR.placeholderNote };
  }
  // The URL stopped working (403/404/expired, or the request failed): it is no
  // longer downloadable, and the row says so instead of offering a dead button.
  if (item.status === "gone") {
    const why = str(item.note) ? ` (${item.note})` : "";
    return { text: STR.gone, tone: "is-bad", note: `${STR.goneNote}${why}` };
  }
  if (row.live) return { text: STR.live, tone: "is-run", note: STR.liveNote };
  if (row.variantState === "failed") return { text: STR.unknownQuality, tone: "is-warn", note: STR.variantFailed };
  if (kindOf(item) === "audio") return { text: STR.audio, tone: "is-idle", note: "" };
  return { text: STR.ready, tone: "is-idle", note: "" };
}

function isDrm(row) {
  return !!(row && ((row.item && row.item.drm) || row.drmActive));
}

/** An item whose URL the network proved dead (403/404/expired/failed). */
function isGone(row) {
  return !!(row && row.item && row.item.status === "gone");
}

/** Sort key: live items (0) float above gone/unavailable ones (1). */
function goneRank(item) {
  return item && item.status === "gone" ? 1 : 0;
}

function renderItemActions(row) {
  const item = row.item;
  if (!item) return;
  const kind = kindOf(item);
  const hidden = kind === "hidden";
  const drm = isDrm(row);
  const canDownload = !hidden && !drm && !row.live && !isGone(row);
  const download = row.refs.downloadBtn;
  if (download) {
    download.disabled = !canDownload;
    setTitle(
      download,
      hidden
        ? STR.noUrl
        : drm
          ? STR.drmShort
          : row.live
            ? STR.liveDownload
            : STR.downloadHint
    );
  }

  const preview = row.refs.previewBtn;
  if (preview) {
    preview.disabled = hidden || drm;
    setTitle(preview, hidden ? STR.noUrl : drm ? STR.drmShort : STR.actPreview);
  }

  const live = row.refs.liveBtn;
  if (live) {
    // The label lives in the template next to its recording dot; only the
    // visibility is ours to change.
    const offer = row.live && kindOf(item) === "hls" && !drm;
    setHidden(live, !offer);
  }
}

function onItemAction(row, event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const item = row.item;
  if (!item) return;

  if (target.closest(".download-btn")) {
    event.preventDefault();
    startDownload(row, "download");
    return;
  }
  if (target.closest(".live-btn")) {
    event.preventDefault();
    startDownload(row, "live");
    return;
  }
  if (target.closest(".preview-btn")) {
    event.preventDefault();
    openPreviewFor(row);
  }
}

// The download list is its own group below the detected list, so a job started
// while the panel sits at the top would run out of sight. Bring the group's
// heading into view — instantly, so no animation can race a click that follows,
// and only when it is not already on screen, so repeated downloads do not bounce
// the view around.
//
// The panel document is the scroller (the top bar and the status bar are sticky
// inside it), so the viewport is the band to measure against; the top bar covers
// the first pixels of it, hence the inset.
function revealDownloads() {
  const group = el.jobs && el.jobs.closest(".group");
  if (!group) return;
  const bar = document.querySelector(".topbar");
  const inset = bar ? bar.getBoundingClientRect().height : 0;
  const head = group.getBoundingClientRect();
  const view = window.innerHeight || document.documentElement.clientHeight;
  if (head.top >= inset && head.top < view - 24) return;
  window.scrollTo({ top: Math.max(0, head.top + window.scrollY - inset), behavior: "instant" });
}

async function startDownload(row, mode) {
  const item = row.item;
  if (!item) return;
  // The buttons are disabled for these rows, but a dispatched event still
  // reaches this handler — refuse here as well so the guarantee lives in code.
  if (isDrm(row)) {
    showToast(STR.drmShort);
    return;
  }
  if (kindOf(item) === "hidden") {
    showToast(STR.noUrl);
    return;
  }
  if (mode === "live" && !row.live) return;
  // A live stream is saved by recording it, never by grabbing a file snapshot:
  // the window would move while the file is written. The Download button is
  // already disabled and titled for this, so only a dispatched event gets here.
  if (mode !== "live" && row.live) {
    showToast(STR.liveDownload);
    return;
  }

  const button = mode === "live" ? row.refs.liveBtn : row.refs.downloadBtn;
  if (button) button.setAttribute("aria-busy", "true");

  const variant = mode === "live" ? null : selectedVariant(row.refs.variant);
  const res = await send({
    type: "START_JOB",
    tabId: item.tabId != null ? item.tabId : tabId,
    item,
    variant,
    mode: mode === "live" ? "live" : "download",
  });

  if (button) button.removeAttribute("aria-busy");

  if (!res || res.ok === false) {
    const message = (res && res.error) || STR.oops;
    showToast(message);
    return;
  }
  if (res.job) upsertJob(res.job);
  revealDownloads();
  scheduleJobsRefresh();
}

// ---------------------------------------------------------------------------
// Variant listing — one request at a time, cached per playlist URL
// ---------------------------------------------------------------------------

function queueVariants(row) {
  if (!row || row.variantQueued || row.variantState) return;
  const item = row.item;
  if (!item || !isPlaylistItem(item) || !item.url) return;
  row.variantQueued = true;
  variantQueue.push(row);
  pumpVariants();
}

let variantActive = 0;
const VARIANT_CONCURRENCY = 3;
function pumpVariants() {
  if (variantPump || variantActive >= VARIANT_CONCURRENCY || !variantQueue.length) return;
  variantPump = setTimeout(() => {
    variantPump = 0;
    while (variantActive < VARIANT_CONCURRENCY && variantQueue.length) {
      const row = variantQueue.shift();
      if (!row || !row.li.isConnected || row.variantState) continue;
      variantActive += 1;
      void ensureVariants(row).finally(() => {
        variantActive -= 1;
        pumpVariants();
      });
    }
  }, 20);
}

function ensureVariants(row) {
  const item = row.item;
  if (!item || !isPlaylistItem(item) || !item.url) return Promise.resolve(null);
  if (row.variantPending) return row.variantPending;
  if (row.variantState === "ready" || row.variantState === "failed") return Promise.resolve(row.variantResp);
  if (variantCache.has(item.url)) {
    applyVariants(row, variantCache.get(item.url));
    return Promise.resolve(row.variantResp);
  }

  row.variantState = "loading";
  row.variantQueued = false;
  const select = row.refs.variant;
  if (select) select.setAttribute("aria-busy", "true");

  row.variantPending = send({ type: "LIST_VARIANTS", url: item.url })
    .then((res) => {
      row.variantPending = null;
      if (!row.li.isConnected) return null;
      if (!res || res.ok === false) {
        row.variantState = "failed";
        const el2 = row.refs.variant;
        if (el2) el2.removeAttribute("aria-busy");
        renderItemStatus(row);
        renderItemActions(row);
        return null;
      }
      variantCache.set(item.url, res);
      applyVariants(row, res);
      return res;
    })
    .catch(() => {
      row.variantPending = null;
      row.variantState = "failed";
      if (row.refs.variant) row.refs.variant.removeAttribute("aria-busy");
      renderItemStatus(row);
      return null;
    });

  return row.variantPending;
}

function applyVariants(row, res) {
  const item = row.item;
  if (!item || !res) return;
  row.variantState = "ready";
  row.variantResp = res;
  const select = row.refs.variant;
  if (select) select.removeAttribute("aria-busy");

  // This master lists the playlists it is made of: its video variants and its
  // alternate (audio) renditions. Those are CHILDREN, not videos, so record them
  // as suppressed and repaint — that is what collapses "the video" and "the
  // audio" back into the single row the master already is.
  if (res.type === "master" && !suppressedMasters.has(item.url)) {
    suppressedMasters.add(item.url);
    let added = false;
    for (const v of Array.isArray(res.variants) ? res.variants : []) {
      if (v && v.uri && v.uri !== item.url) {
        childPlaylistUrls.add(v.uri);
        try { childPlaylistUrls.add(new URL(v.uri, item.url).href); } catch { /* ignore */ }
        added = true;
      }
    }
    for (const r of Array.isArray(res.renditions) ? res.renditions : []) {
      if (r && r.uri && r.uri !== item.url) {
        childPlaylistUrls.add(r.uri);
        added = true;
      }
    }
    if (added) paintItemsSoon();
  }
  if (res.drm) {
    row.drmActive = true;
    if (!item.drm) item.drm = { code: "DRM", reason: res.drm, message: STR.drmBlocked };
  }
  if (res.isLive === true) row.live = true;
  if (num(res.duration) > 0 && !num(item.duration)) item.duration = num(res.duration);
  if (res.note) row.note = str(res.note);

  renderVariantSelect(row, Array.isArray(res.variants) ? res.variants : [], res.best);
  renderItemFrame(row);
  renderItemStatus(row);
  renderItemActions(row);
  paintPeekTile(row);
  if (row.li.dataset.kind !== kindOf(item)) row.li.dataset.kind = kindOf(item);
}

/**
 * Row thumbnails.
 *
 * The user wants to see what a video IS before hovering — a still frame in the
 * row — then watch it play on hover, then open it large on click. A thumbnail
 * is therefore grabbed once per URL, on demand, and cached.
 *
 * Cost control matters here because the user is on a metered connection:
 *   * a page-provided `poster` is reused for free when the scan captured one;
 *   * otherwise ONE frame is grabbed, and only for a row the user can actually
 *     see (IntersectionObserver), one at a time, never more than the cache cap;
 *   * the grab goes through the same same-origin localizer the peek uses, so it
 *     can never taint a canvas or pull more than PEEK_MAX_BYTES.
 */
/**
 * Per-item preview state, keyed by `itemKey(item)`.
 *
 * `poster` is a frame URL the row thumbnail shows, and — for a real grabbed
 * frame — also what the secondary (hover) window opens with before it starts
 * playing, so opening it is never a black box. `ready` mirrors `revealedKeys`.
 */
const previewCache = new Map(); // key -> { poster, ready }
const PREVIEW_CACHE_MAX = 60;

// ---------------------------------------------------------------------------
// The preview gate
//
// The user's rule: a source becomes a ROW only once its preview image exists.
// Detection still happens in the background — the item is found, classified and
// downloadable — but a row is withheld until its preview picture is ready, so
// every row that appears has both a preview picture and a working hover
// preview. The frame grab runs off a small queue fed by the SCAN (prepQueue),
// not by the visible rows, because a hidden row has no DOM to observe: the
// picture is fetched first and only then does the row appear.
//
// Reasons that cannot produce a frame (a dead URL, DRM, audio-only) are never
// gated: there is nothing to wait for, and hiding a row that can never show a
// frame would hide a video forever.
// ---------------------------------------------------------------------------

/** Keys whose picture is ready (or was given up on). */
const revealedKeys = new Set();
/** Keys whose preview could not be produced and which are parked on the
 *  "unavailable" shelf — reversible: a later successful grab promotes them back
 *  into the live list, and a source the network proves dead parks here too. */
const parkedKeys = new Set();
/** How many grab attempts each key has had, so a genuinely unreachable source is
 *  retried a couple of times and then left alone. */
const prepAttempts = new Map();
/** When each parked key may next be re-grabbed, so retries are spaced out. */
const prepNextAt = new Map();
/** Base spacing between automatic retries of a parked source. */
const PREVIEW_RETRY_MS = 8000;
/** Ceiling on that backoff, so an unreachable source is re-checked occasionally
 *  rather than never — a page can always become reachable again. */
const PREVIEW_RETRY_MAX_MS = 60000;
/** Per-key backstop timers: park a row if no frame ever arrives. */
const previewGateTimers = new Map();

/** Does this item need a preview picture before it may be listed? */
function needsPreviewGate(item) {
  if (!item) return false;
  const kind = kindOf(item);
  // Live, DRM, dead and audio-only rows either cannot be framed or are not
  // offered as video; withholding them would just hide them permanently.
  if (kind === "drm" || kind === "hidden" || kind === "audio" || kind === "dash") return false;
  // An audio rendition playlist (e.g. X's `/pl/mp4a/128000/x.m3u8`) never
  // produces a frame and is never a video row when the full playlist is in the
  // scan; without suppression it showed up as a second "video" that downloaded
  // audio-only ("no picture, only sound"). Only gate it when it really is a
  // standalone audio source, so it stays listable in that case.
  if (item && (item.audioRendition || isAudioRenditionUrl(item.url)) && !hasNonAudioPlaylistSibling(item)) {
    return false;
  }
  if (item.status === "gone") return false;
  return true;
}

/** May this item be drawn as a row right now? */
function visibleReady(item) {
  if (!needsPreviewGate(item)) return true;
  const key = itemKey(item);
  if (revealedKeys.has(key)) return true;
  // A freshly detected, reachable source is usable immediately. The thumbnail
  // is an enhancement that fills in asynchronously; it must never hide a live
  // source. Only a source with a taken preview (revealed) or a proven-dead one
  // is governed by the shelf. This keeps resurrected/reachable sources in the
  // main list even when their preview grab is still queued or slow.
  if (item && item.status !== "gone" && !parkedKeys.has(key)) return true;
  return false;
}

/**
 * Is this item parked on the "unavailable" shelf rather than in the live list?
 *
 * Two things park an item: the network proved its address dead (403/404/expired
 * — the old `gone` verdict), or its preview picture could not be produced (the
 * grab failed, or the gate gave up waiting for it). While a preview is simply
 * still being fetched the row is hidden, exactly as before — it is not parked
 * until it has actually failed, so nothing jumps on and off the shelf.
 *
 * A parked row is still DRAWN (the find is never lost), just moved below the
 * live rows and de-emphasised. It is reversible: a preview that later succeeds
 * — or an address that comes back to life — promotes it straight back up.
 */
function itemOnShelf(item) {
  if (!item) return false;
  if (item.status === "gone") return true;
  if (!needsPreviewGate(item)) return false;
  const key = itemKey(item);
  if (revealedKeys.has(key)) return false;
  return parkedKeys.has(key);
}

/** The stored preview state for an item key (never null). */
function previewEntry(key) {
  let entry = previewCache.get(key);
  if (!entry) {
    entry = { poster: "", ready: false };
    previewCache.set(key, entry);
    if (previewCache.size > PREVIEW_CACHE_MAX) {
      const oldest = previewCache.keys().next().value;
      if (oldest && !revealedKeys.has(oldest)) previewCache.delete(oldest);
    }
  }
  return entry;
}

/** Remember the picture for an item (a page poster, or a grabbed frame). */
function setPreviewPoster(item, url) {
  if (!item || !url) return;
  const entry = previewEntry(itemKey(item));
  // A grabbed frame is the row thumbnail; a page poster is free and reused. A
  // real frame (blob:) is preferred and never overwritten by a remote poster.
  if (entry.poster && entry.poster.startsWith("blob:") && !String(url).startsWith("blob:")) return;
  entry.poster = url;
  const row = itemRows.get(itemKey(item));
  if (row && row.item === item) paintThumb(row, url);
}

/** The preview picture for an item key, or "" if none is known. */
function previewPosterOf(key) {
  const entry = previewCache.get(key);
  return entry ? entry.poster : "";
}

/**
 * The preview for this item is ready (or gave up): let its row appear. Accepts a
 * row or a bare item, so the gate can be released from the grab queue even
 * before any row exists.
 *
 * This is the PROMOTION path: a source parked on the "unavailable" shelf whose
 * picture later arrives (or whose address comes back to life) is moved straight
 * back into the live list.
 */
function previewReady(rowOrItem) {
  const item = rowOrItem && rowOrItem.item ? rowOrItem.item : rowOrItem;
  if (!item) return;
  const key = itemKey(item);
  const timer = previewGateTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    previewGateTimers.delete(key);
  }
  const entry = previewEntry(key);
  entry.ready = true;
  const wasParked = parkedKeys.delete(key);
  if (revealedKeys.has(key) && !wasParked) return;
  revealedKeys.add(key);
  paintItemsSoon();
}

/**
 * Park an item on the "unavailable" shelf: its preview picture could not be
 * produced (it is not lost — the find is still shown, just moved out of the way
 * of the usable sources). Reversible: `previewReady` promotes it back.
 */
function parkPreview(rowOrItem) {
  const item = rowOrItem && rowOrItem.item ? rowOrItem.item : rowOrItem;
  if (!item) return;
  const key = itemKey(item);
  const timer = previewGateTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    previewGateTimers.delete(key);
  }
  if (revealedKeys.has(key) || parkedKeys.has(key)) return;
  parkedKeys.add(key);
  paintItemsSoon();
}

/** Arm the backstop so an item whose frame never arrives is parked on the shelf. */
function armPreviewGate(item) {
  if (!item || !needsPreviewGate(item)) return;
  const key = itemKey(item);
  if (revealedKeys.has(key) || parkedKeys.has(key) || previewGateTimers.has(key)) return;
  previewGateTimers.set(
    key,
    setTimeout(() => {
      previewGateTimers.delete(key);
      // No picture in time: it belongs on the shelf, not in the live list. If the
      // grab simply has not finished yet, its own completion will promote it.
      if (!revealedKeys.has(key)) parkPreview(item);
    }, PREVIEW_GATE_MS)
  );
}

/** Apply a poster/thumbnail image to a row's thumb box, if it has one. */
function paintThumb(row, url) {
  const box = row.refs.thumb;
  if (!box || !url) return;
  if (row.thumbUrl === url) return;
  row.thumbUrl = url;
  const img = document.createElement("img");
  img.className = "item__thumb-img";
  img.alt = "";
  img.decoding = "async";
  img.src = url;
  box.insertBefore(img, box.firstChild);
  box.classList.add("has-thumb");
}

function queueThumb(item) {
  if (!item || !item.url) return;
  const key = itemKey(item);
  const entry = previewEntry(key);
  // A page poster is free and already correct.
  if (item.poster && !entry.poster) setPreviewPoster(item, item.poster);
  // The row may have just been created (its gate released before it existed), so
  // paint whatever picture is already known onto it now. Missing this left a
  // revealed row with an empty frame.
  const row = itemRows.get(key);
  if (row && row.item === item && entry.poster) paintThumb(row, entry.poster);
  // A picture (page poster or grabbed frame) settles it: the live list.
  if (entry.poster) {
    previewReady(item);
    return;
  }
  // Nothing to wait for: a row that can never show a frame is never gated.
  if (!needsPreviewGate(item)) {
    previewReady(item);
    return;
  }
  if (parkedKeys.has(key)) {
    // A parked source is retried on a slow, backing-off loop so that one which
    // becomes reachable again is promoted — but it is never hammered: a capped
    // number of attempts, spaced further apart each time.
    const attempts = prepAttempts.get(key) || 0;
    const dueAt = prepNextAt.get(key) || 0;
    if (attempts >= PREVIEW_MAX_ATTEMPTS || Date.now() < dueAt) return;
  }
  if (prepStates.get(key) === "queued" || prepStates.get(key) === "grabbing") return;
  // The gate timer is armed when the grab actually starts (see pumpPrep), so an
  // item waiting its turn in the queue is not parked before it was even tried.
  prepStates.set(key, "queued");
  prepQueue.push(item);
  pumpPrep();
}

/**
 * The preview grab queue. Several frames are fetched at once (bounded), fed by
 * every listable item, because a gated row has no DOM to observe: the picture
 * is fetched first and only then does the row appear. Grabbing them in parallel
 * is what keeps a fresh scan from trickling in one row every few seconds.
 */
const prepQueue = [];
const prepStates = new Map(); // key -> "queued" | "grabbing" | "done"
let prepPump = 0;
let prepActive = 0;
const PREP_CONCURRENCY = 4;

function pumpPrep() {
  if (prepPump || prepActive >= PREP_CONCURRENCY || !prepQueue.length) return;
  // Launch as many grabs as there are free slots (a loop, not one per timer).
  prepPump = setTimeout(async () => {
    prepPump = 0;
    while (prepActive < PREP_CONCURRENCY && prepQueue.length) {
      const item = prepQueue.shift();
      const key = itemKey(item);
      if (revealedKeys.has(key) || previewPosterOf(key)) {
        prepStates.set(key, "done");
        continue;
      }
      prepActive += 1;
      prepStates.set(key, "grabbing");
      // Arm the backstop now that this grab owns a slot: if no frame arrives in
      // time the row is parked rather than withheld forever.
      armPreviewGate(item);
      void (async () => {
        // Hard backstop per grab: whatever the localizer/decoder does, one
        // stalled source must never occupy a prep slot forever (the queue had
        // 5 items left waiting with every slot stuck, so later rows — like a
        // split-audio master — never appeared). The grab is raced against a
        // deadline slightly past THUMB_GRAB_MS and the slot is always released.
        const hardStop = new Promise((resolve) => setTimeout(resolve, THUMB_GRAB_MS + 1500));
        try {
          await Promise.race([grabThumb(item), hardStop]);
        } finally {
          prepActive -= 1;
          prepStates.set(key, "done");
          pumpPrep();
        }
      })();
    }
    if (prepActive < PREP_CONCURRENCY && prepQueue.length) pumpPrep();
  }, 25);
}

/** Grab one frame for an item and cache it. Bounded and self-aborting. */
async function grabThumb(item) {
  if (!item || !item.url) {
    previewReady(item);
    return;
  }
  const key = itemKey(item);
  const ctrl = new AbortController();
  let live = true;
  const ctx = { ctrl, urls: [], alive: () => live };
  const timeout = setTimeout(() => {
    live = false;
    ctrl.abort();
  }, THUMB_GRAB_MS);

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  // The element must be genuinely rendered for Chrome to decode it; the class
  // parks it out of the way without hiding it (a hidden video never decodes).
  video.className = "capture-video";
  video.setAttribute("aria-hidden", "true");
  document.body.appendChild(video);

  try {
    // A finished download is the best source (offline, exact bytes).
    const job = jobForItem(item);
    let attached = false;
    if (job) {
      const file = await openJobFile(job).catch(() => null);
      if (file) {
        const ts = await looksLikeTs(job, file);
        if (ts) {
          const playlist = tsPlaylist(file, num(job.duration) || num(job.recordedSec));
          ctx.urls.push(playlist.segment, playlist.playlist);
          attachThumbHls(video, playlist.playlist, ctx);
          attached = true;
        } else {
          const url = URL.createObjectURL(file);
          ctx.urls.push(url);
          video.src = url;
          attached = true;
        }
      }
    }
    if (!attached) {
      const kind = kindOf(item);
      if (kind === "hls") {
        // A row thumbnail only needs one frame: take the opening segment
        // rather than the four-scene hover montage, so the row appears sooner
        // and uses less data.
        const local = await lzLocalHls(ctx, item.url, 0, false, 1);
        if (local) {
          attachThumbHls(video, local, ctx);
          attached = true;
        }
      } else {
        const local = await lzLocalFile(ctx, item.url, true);
        if (local && local.url) {
          // Set src from inside the same task that produced it. The element is
          // already in the document, so this starts a real load.
          video.setAttribute("src", local.url);
          attached = true;
        } else if (local && local.playlist) {
          attachThumbHls(video, local.playlist, ctx);
          attached = true;
        }
      }
    }
    if (!attached) return;
    // Do NOT call load() after setting src: load() resets the element to
    // networkState HAVE_NOTHING and threw away the source we just set, which is
    // why the grab always timed out at readyState 0. Setting src already starts
    // the load; play() forces the decode, and the short settle lets currentSrc
    // resolve before a frame is asked for.
    video.play().catch(() => {});
    await new Promise((r) => setTimeout(r, 60));
    await waitCanPlay(video, 3000);
    const url = await grabFrame(video, 1.5);
    if (url) setPreviewPoster(item, url);
  } catch (e) {
    /* a thumbnail is a nicety; a failure never surfaces */
  } finally {
    clearTimeout(timeout);
    live = false;
    ctrl.abort();
    try {
      video.removeAttribute("src");
      video.load();
    } catch (e) {
      /* detached */
    }
    if (video.parentNode) video.parentNode.removeChild(video);
    // Release every object URL the grab made, except the one that became the
    // cached poster — the row still needs that one.
    const keep = previewPosterOf(key);
    for (const u of ctx.urls) {
      if (u === keep) continue;
      try {
        URL.revokeObjectURL(u);
      } catch (e) {
        /* gone */
      }
    }
    // A picture means the live list; none means the source is parked on the
    // shelf (still shown, just out of the way) and may be retried later.
    if (keep) previewReady(item);
    else {
      // Record the attempt and space the next one out, so a genuinely dead
      // source is retried a couple of times and then left quiet.
      const attempts = (prepAttempts.get(key) || 0) + 1;
      prepAttempts.set(key, attempts);
      prepNextAt.set(key, Date.now() + Math.min(PREVIEW_RETRY_MS * attempts, PREVIEW_RETRY_MAX_MS));
      prepStates.delete(key);
      parkPreview(item);
    }
  }
}

function attachThumbHls(video, url, ctx) {
  const Hls = window.Hls;
  if (!Hls || (Hls.isSupported && !Hls.isSupported())) return false;
  let instance;
  try {
    instance = new Hls({ enableWorker: false, lowLatencyMode: false, maxBufferLength: 4, backBufferLength: 0 });
  } catch (e) {
    return false;
  }
  instance.on(Hls.Events.MEDIA_ATTACHED, () => instance.loadSource(url));
  instance.on(Hls.Events.ERROR, (_e, data) => {
    if (data && data.fatal) {
      ctx.hls = instance;
      instance.destroy();
    }
  });
  ctx.hls = instance;
  instance.attachMedia(video);
  return true;
}

function waitCanPlay(video, timeoutMs) {
  return new Promise((resolve) => {
    if (video.readyState >= 2) return resolve(true);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      video.removeEventListener("canplay", ok);
      video.removeEventListener("loadeddata", ok);
      clearTimeout(timer);
      resolve(ok);
    };
    const ok = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    video.addEventListener("canplay", ok);
    video.addEventListener("loadeddata", ok);
  });
}

function renderVariantSelect(row, variants, best) {
  const select = row.refs.variant;
  if (!select) return;

  const usable = variants.filter((v) => v && v.uri);
  if (usable.length < 2) {
    if (select.childElementCount) select.textContent = "";
    setHidden(select, true);
    return;
  }

  const previous = select.value;
  const signature = usable.map((v) => v.uri).join("|");
  if (select.dataset.sig !== signature) {
    select.dataset.sig = signature;
    select.textContent = "";
    const bestUri = best && best.uri;
    for (const variant of usable) {
      const option = document.createElement("option");
      option.value = variant.uri;
      option.textContent = variantLabel(variant);
      option.dataset.bandwidth = variant.bandwidth != null ? String(variant.bandwidth) : "";
      option.dataset.width = variant.width != null ? String(variant.width) : "";
      option.dataset.height = variant.height != null ? String(variant.height) : "";
      option.selected = variant.uri === bestUri;
      select.appendChild(option);
    }
  } else if (previous) {
    select.value = previous;
  }
  setHidden(select, false);
}

function variantLabel(variant) {
  const parts = [];
  if (num(variant.height) > 0) parts.push(`${Math.round(num(variant.height))}p`);
  else if (num(variant.width) > 0) parts.push(`${Math.round(num(variant.width))}w`);
  if (num(variant.bandwidth) > 0) parts.push(`${Math.round(num(variant.bandwidth) / 1000)} kbps`);
  const codec = str(variant.codecs).split(",")[0].trim();
  if (codec) parts.push(codec);
  if (!parts.length) {
    const name = str(variant.name).trim();
    if (name) parts.push(name);
    else parts.push(fileNameOf(variant.uri) || "پیش‌فرض");
  }
  return parts.join(" · ");
}

function selectedVariant(select) {
  if (!select || select.hidden || !select.options.length) return null;
  const option = select.selectedOptions && select.selectedOptions[0] ? select.selectedOptions[0] : select.options[select.selectedIndex];
  if (!option || !option.value) return null;
  return {
    uri: option.value,
    bandwidth: Number(option.dataset.bandwidth) || 0,
    width: Number(option.dataset.width) || 0,
    height: Number(option.dataset.height) || 0,
  };
}

// ---------------------------------------------------------------------------
// Items → DOM
// ---------------------------------------------------------------------------

function renderItems() {
  // Feed the prep queue for EVERY listable item, shown or not: a gated row has
  // no DOM to observe, so its frame grab is what lets it appear at all.
  for (const item of scanItems) if (visibleItem(item)) queueThumb(item);

  // An audio-only file that is one half of a video the page also published
  // (the YouTube shape) is not its own row: it is hidden so the video shows as a
  // single entry with sound.
  const dupAudio = duplicatedAudioKeys();

  // Every listable item, then split: the usable ones go in the main list, the
  // ones whose preview could not be produced (or that the network proved dead)
  // go below a divider on the "unavailable" shelf. Nothing is dropped — a row
  // that becomes ready again is promoted back into the live part on the next
  // render, because both parts are the SAME list and the same row objects.
  const listable = scanItems
    .filter(visibleItem)
    .filter((item) => !dupAudio.has(itemKey(item)));
  const live = listable
    .filter((item) => visibleReady(item) && !itemOnShelf(item))
    .sort((a, b) => goneRank(a) - goneRank(b));
  const shelf = listable
    .filter((item) => itemOnShelf(item))
    .sort((a, b) => goneRank(a) - goneRank(b));
  const divider = dividerNode(shelf.length);

  // The drawn order: live rows, then the divider (with its fold toggle), then
  // the shelf rows. The shelf rows are always kept in the DOM (so unfolding does
  // not rebuild them) and merely hidden while the shelf is folded.
  const orderedKeys = [];
  const keep = new Set();
  for (const item of live) {
    const key = itemKey(item);
    keep.add(key);
    orderedKeys.push(key);
  }
  const showShelf = shelf.length > 0 && (asideOpen || live.length === 0);
  if (shelf.length > 0) {
    orderedKeys.push(DIVIDER_KEY);
    for (const item of shelf) {
      const key = itemKey(item);
      keep.add(key);
      orderedKeys.push(key);
    }
  }

  // A row whose item is not listable at all is dropped.
  for (const [key, row] of itemRows) {
    if (keep.has(key)) continue;
    if (peek.row === row) peekStop();
    if (activeRow === row) closePreview();
    row.li.remove();
    itemRows.delete(key);
  }

  const paint = (item, onShelf) => {
    const key = itemKey(item);
    let row = itemRows.get(key);
    if (!row) {
      row = createItemRow(key);
      itemRows.set(key, row);
      el.items.appendChild(row.li);
    }
    row.li.classList.toggle("is-aside", onShelf);
    updateItemRow(row, item);
  };
  live.forEach((item) => paint(item, false));
  shelf.forEach((item) => paint(item, true));

  // The divider sits between the two groups; it is created once and reused.
  if (shelf.length > 0 && divider) el.items.appendChild(divider);
  orderRows(el.items, orderedKeys);

  // Visibility, applied AFTER placement so a folded row never flashes:
  //   * live rows are always visible,
  //   * a shelf row is visible only while the shelf is unfolded.
  for (const item of live) {
    const row = itemRows.get(itemKey(item));
    if (row) row.li.hidden = false;
  }
  for (const item of shelf) {
    const row = itemRows.get(itemKey(item));
    if (row) row.li.hidden = !showShelf;
  }
  if (divider) divider.hidden = false;

  renderUnavailable(shelf.length, live.length);
  setHidden(el.itemsEmpty, listable.length > 0);
  // With no rows but a known player, the empty state explains what is actually
  // happening instead of implying the page has no video.
  renderEmptyState(listable.length > 0);
}

/**
 * The divider that separates the live list from the "unavailable" shelf. One
 * node, reused, so the fold the user chose survives every scan repaint.
 */
function dividerNode(count) {
  if (!dividerEl) {
    dividerEl = document.createElement("li");
    dividerEl.className = "divider";
    dividerEl.dataset.key = DIVIDER_KEY;
    const text = document.createElement("span");
    text.className = "divider__text";
    dividerEl.appendChild(text);
    dividerRefs = { text };
  }
  setText(dividerRefs.text, STR.unavailableDivider(count));
  return dividerEl;
}

/** Keep the section-header control in step with the shelf: it shows the count
 *  and folds the shelf, and it only exists while there is something to fold. */
function renderUnavailable(count, liveCount) {
  const toggle = el.unavailableToggle;
  if (!toggle) return;
  setHidden(toggle, count === 0);
  if (count === 0) return;
  const open = asideOpen || liveCount === 0;
  setAttr(toggle, "aria-pressed", open ? "true" : "false");
  toggle.title = STR.unavailableDivider(count);
  setText(toggle, open ? STR.unavailableHide : STR.unavailableShow(count));
}

/** The list is empty: say *why* (no media at all, or a player whose address the
 *  page has not exposed yet). Cheap — only touches the DOM when it changes. */
function renderEmptyState(hasRows) {
  const box = el.itemsEmpty;
  if (!box || hasRows) return;
  const pending = scanPending > 0;
  const title = box.querySelector(".empty__title");
  const body = box.querySelector(".empty__body");
  if (title) {
    if (!title.dataset.defaultText) title.dataset.defaultText = title.textContent;
    setText(title, pending ? STR.itemsPendingTitle : title.dataset.defaultText);
  }
  if (body) {
    if (!body.dataset.defaultHtml) body.dataset.defaultHtml = body.innerHTML;
    if (pending) {
      if (body.textContent !== STR.itemsPendingBody) body.textContent = STR.itemsPendingBody;
    } else if (body.innerHTML !== body.dataset.defaultHtml) {
      body.innerHTML = body.dataset.defaultHtml;
    }
  }
}

/**
 * The scan updates arrive in bursts (one per request while a page plays), and
 * every one of them used to re-render the whole list synchronously. One frame
 * is enough to paint them all: requests that land faster than the panel can
 * paint cost exactly one render. Mirrors `paintJobsSoon`, including the timer,
 * because a backgrounded panel has its animation frames throttled.
 */
function paintItemsSoon() {
  if (itemsFrame || itemsFallback) return;
  itemsFrame = requestAnimationFrame(() => {
    itemsFrame = 0;
    clearTimeout(itemsFallback);
    itemsFallback = 0;
    renderItems();
  });
  itemsFallback = setTimeout(() => {
    if (itemsFrame) {
      cancelAnimationFrame(itemsFrame);
      itemsFrame = 0;
      itemsFallback = 0;
      renderItems();
    }
  }, PAINT_FALLBACK_MS);
}

function orderRows(container, keys) {
  if (!container) return;
  const children = container.children;
  if (children.length !== keys.length) return moveInto(container, keys);
  for (let i = 0; i < keys.length; i += 1) {
    if (children[i].dataset.key !== keys[i]) return moveInto(container, keys);
  }
  return undefined;
}

function moveInto(container, keys) {
  const byKey = new Map();
  for (const child of Array.from(container.children)) byKey.set(child.dataset.key, child);
  const frag = document.createDocumentFragment();
  for (const key of keys) {
    const node = byKey.get(key);
    if (node) frag.appendChild(node);
  }
  container.appendChild(frag);
}

// ---------------------------------------------------------------------------
// Hover preview — "living thumbnail"
//
// The window is summoned by the row, dismissed by the row's controls, and placed
// beside the row instead of over it: aiming at Download must never be a way to
// start a video, and that button must never end up underneath one.
// ---------------------------------------------------------------------------

/** Which URL the tile would play, if any. Cheap: never awaited. */
function peekSource(row) {
  const item = row.item;
  if (!item) return null;
  const kind = kindOf(item);
  if (kind === "hidden" || kind === "drm" || isDrm(row)) return null;
  if (kind === "dash") return null;
  // A dead URL has nothing to preview, and its preview would just fail.
  if (item.status === "gone") return null;
  const chosen = selectedVariant(row.refs.variant);
  const url = str(chosen ? chosen.uri : item.url);
  return url ? { kind, url, chosen: chosen || null } : null;
}

/**
 * The living preview is the row's own thumbnail: it plays IN PLACE of the still
 * picture, and leaving the row turns it back into the picture. So there is no
 * geometry to compute — opening lights the box (CSS does the rest) and closing
 * just clears the class. The preview is deliberately larger than a chip
 * (see `.item__thumb` in panel.css) so the motion is worth watching.
 */
function openPeekBox(row) {
  const tile = row && row.refs.peek;
  if (!tile) return;
  tile.classList.add("is-live");
}

function closePeekBox(row) {
  const tile = row && row.refs.peek;
  if (!tile) return;
  tile.classList.remove("is-live", "is-playing");
}

function paintPeekTile(row) {
  const tile = row.refs.peek;
  if (!tile) return;
  const source = peekSource(row);
  const playable = !!source && source.kind !== "audio";
  // A row that cannot be previewed (audio, DRM, dead) keeps its plain
  // thumbnail; there is no chip to hide any more, so the box simply stays a
  // still frame.
  if (playable) {
    tile.tabIndex = 0;
    tile.removeAttribute("aria-disabled");
  } else {
    tile.tabIndex = -1;
    tile.setAttribute("aria-disabled", "true");
    tile.classList.remove("is-live", "is-playing");
  }
  // The still picture the box shows — the row's own frame — so a hover turns a
  // real picture into a video instead of a black box.
  const poster = posterFor(row);
  if (row.refs.poster) {
    const wanted = poster || "";
    if (row.refs.poster.getAttribute("data-src") !== wanted) {
      row.refs.poster.setAttribute("data-src", wanted);
      if (wanted) row.refs.poster.src = wanted;
      else row.refs.poster.removeAttribute("src");
    }
    row.refs.poster.hidden = !wanted;
  }
  const hasPoster = !!poster;
  if (tile.classList.contains("has-poster") !== hasPoster) tile.classList.toggle("has-poster", hasPoster);
  // The play glyph only shows while idle and unplayed; once pixels move, or a
  // still picture is present, it steps aside.
  if (row.refs.idle) setHidden(row.refs.idle, (peek.row === row && peek.playing) || hasPoster);
}

/** The preview picture for a row: the grabbed frame, else the page's poster. */
function posterFor(row) {
  const item = row && row.item;
  if (!item) return "";
  const cached = previewPosterOf(itemKey(item));
  return cached || str(item.poster);
}

/** Where the pointer last was, as the browser reported it. Used to decide, when
 *  the grace timer fires, whether the pointer is on the picture even though no
 *  pointer event is reaching the row (the window is a fixed overlay, so the row
 *  can stop receiving moves while the picture is still under the pointer). */
let peekPointer = { x: -1, y: -1 };

function peekNotePoint(event) {
  if (event && typeof event.clientX === "number" && typeof event.clientY === "number") {
    peekPointer = { x: event.clientX, y: event.clientY };
  }
}

/** True when (x, y) is on the row. Since the living preview is the row's own
 *  thumbnail, being on the row is exactly being in the preview's presence — the
 *  old gap-between-window-and-row logic has no meaning now. */
function peekInPresence(row, x, y) {
  if (typeof x !== "number" || typeof y !== "number") return true;
  const pad = 10;
  const box = row.li.getBoundingClientRect();
  return x >= box.left - pad && x <= box.right + pad && y >= box.top - pad && y <= box.bottom + pad;
}

/**
 * True when the pointer is on a thing the user can act on. The preview tile is
 * the one exception: it carries `role="button"` because clicking it opens the
 * screening room, and hovering the row (which contains it) is how the living
 * preview is summoned in the first place.
 */
function overPeekControl(node) {
  const control = node && node.closest && node.closest("button, select, a, input, textarea, [role='button']");
  return !!control && !control.closest("[data-peek]");
}

/** Pointer is on the row: wait out the intent delay, then open the window. */
function peekWant(row) {
  if (!row.li.isConnected) return;
  if (peek.row === row && (peek.media || peek.timer)) return;
  if (!peekSource(row)) return;
  peekStop();
  peek.row = row;
  const token = ++peek.token;
  peek.timer = setTimeout(() => {
    peek.timer = 0;
    if (token === peek.token && peek.row === row) peekStart(row, token);
  }, PEEK_DELAY_MS);
}

/** Pointer left the row. It may be on its way to the picture, the download
 *  button, or back, so the window survives a short absence instead of
 *  flickering shut — and it is kept alive outright while the pointer is on the
 *  picture or in the gap between it and the row. */
function peekDrop(row) {
  if (peek.row !== row) return;
  if (peekInPresence(row, peekPointer.x, peekPointer.y)) return;
  clearTimeout(peek.grace);
  peek.grace = setTimeout(() => {
    peek.grace = 0;
    if (peek.row !== row) return;
    // Focus counts as presence too: the keyboard has no pointer to hover with.
    if (row.li.matches(":hover") || row.li.contains(document.activeElement)) return;
    if (peekInPresence(row, peekPointer.x, peekPointer.y)) return;
    peekStop();
  }, PEEK_GRACE_MS);
}

function peekStop(reason) {
  peek.token += 1;
  clearTimeout(peek.timer);
  clearTimeout(peek.grace);
  peek.timer = 0;
  peek.grace = 0;
  if (peek.ctrl) {
    try {
      peek.ctrl.abort();
    } catch (e) {
      /* already aborted */
    }
    peek.ctrl = null;
  }
  if (peek.hls) {
    try {
      peek.hls.destroy();
    } catch (e) {
      /* already gone */
    }
    peek.hls = null;
  }
  if (peek.media) {
    const media = peek.media;
    try {
      media.pause();
      media.removeAttribute("src");
      media.load();
    } catch (e) {
      /* detached */
    }
    media.remove();
    peek.media = null;
  }
  for (const url of peek.urls) URL.revokeObjectURL(url);
  peek.urls.length = 0;
  const row = peek.row;
  peek.row = null;
  peek.remote = false;
  peek.full = false;
  peek.playing = false;
  if (row) {
    closePeekBox(row);
    row.li.classList.remove("is-peeking");
    if (row.refs.idle) setHidden(row.refs.idle, false);
    paintPeekTile(row);
  }
}

function peekRestart() {
  const row = peek.row;
  if (!row) return;
  // `peekStop` clears `full`; the click-to-play choice must survive the
  // restart, so it is carried across explicitly.
  const full = peek.full;
  peekStop();
  peek.full = full;
  peekWant(row);
}

async function peekStart(row, token) {
  const item = row.item;
  if (!item || !row.li.isConnected) return;
  const source = peekSource(row);
  const tile = row.refs.peek;
  if (!source || !tile) return;

  const media = document.createElement("video");
  media.className = "peek__video";
  media.muted = true;
  media.defaultMuted = true;
  media.playsInline = true;
  media.setAttribute("playsinline", "");
  media.setAttribute("muted", "");
  media.preload = "auto";
  // A montage loops (it is a handful of short scenes); a clicked, full playback
  // does not — it plays through to the end like the real video it is.
  media.loop = !peek.full;
  media.autoplay = true;
  media.tabIndex = -1;
  media.setAttribute("aria-hidden", "true");
  media.disablePictureInPicture = true;

  const live = () => token === peek.token && peek.media === media;

  media.addEventListener("playing", () => {
    if (!live()) return;
    peek.playing = true;
    if (row.refs.peek) row.refs.peek.classList.add("is-playing");
    if (row.refs.idle) setHidden(row.refs.idle, true);
  });
  // `play()` is asked for as soon as a source is attached, which is often before
  // a single byte has decoded: the browser may then hold the promise back, and a
  // window that never moves is worse than no window at all. Data events are the
  // honest signal that playback is now possible, so they get to ask again.
  const kick = () => {
    if (!live() || !media.paused || !media.readyState) return;
    media.play().catch(() => {});
  };
  media.addEventListener("loadeddata", kick);
  media.addEventListener("canplay", kick);
  // A short local clip ends on its own; a montage loops, a full playback holds
  // its last frame.
  media.addEventListener("ended", () => {
    if (!live() || peek.full) return;
    try {
      media.currentTime = 0;
    } catch (e) {
      /* not seekable yet */
    }
    media.play().catch(() => {});
  });
  // The local copy is an optimisation, not the only way: when it cannot play,
  // the site's own URL gets its turn before the window gives up.
  media.addEventListener("error", () => {
    if (!live()) return;
    peekFallback(row, source, media, token);
  });

  // The window opens before the first byte arrives. Waiting for the network
  // would make a hover feel broken; the breathing glyph says "working on it".
  // The geometry is measured now, while the row is still on screen and in its
  // final layout, so the window cannot land half outside the panel.
  openPeekBox(row);
  row.li.classList.add("is-peeking");
  if (row.refs.idle) setHidden(row.refs.idle, false);
  // Appended (not prepended): the living video sits ON TOP of the still poster,
  // and the play glyph (which carries a z-index) stays above both.
  tile.appendChild(media);
  peek.media = media;
  peek.playing = false;
  peek.remote = false;
  peek.ctrl = new AbortController();

  let local = false;
  try {
    local = await peekLoad(row, source, media, token);
  } catch (e) {
    local = false;
  }
  if (!live()) return;
  if (!local) peekFallback(row, source, media, token);
}

/** The local fetch did not produce something playable: use the remote URL. A
 *  second failure is final, because by then both doors have been tried. */
function peekFallback(row, source, media, token) {
  if (token !== peek.token || peek.media !== media) return;
  if (peek.remote) return peekStop();
  peek.remote = true;
  if (peek.hls) {
    try {
      peek.hls.destroy();
    } catch (e) {
      /* gone */
    }
    peek.hls = null;
  }
  for (const url of peek.urls) URL.revokeObjectURL(url);
  peek.urls.length = 0;
  try {
    media.pause();
    media.removeAttribute("src");
    media.load();
  } catch (e) {
    /* detached */
  }
  if (source.kind === "hls") {
    if (!attachPeekHls(media, source.url, token)) peekStop();
    return;
  }
  media.src = source.url;
  media.play().catch(() => {});
}

/** Everything the peek needs, fetched by the panel itself. Returns true when a
 *  source has been attached to the media element. */
async function peekLoad(row, source, media, token) {
  const ctx = { ctrl: peek.ctrl, urls: peek.urls, alive: () => token === peek.token };
  const item = row.item;
  // A click-to-play window (full) plays the WHOLE video, so it streams the
  // site's own URL progressively — the same way the screening room does — rather
  // than localizing every segment through the panel. That keeps a long video
  // from being downloaded just to watch it.
  if (peek.full) {
    peekFallback(row, source, media, token);
    return true;
  }
  // 1. A finished download is the best possible source: it plays offline, needs
  //    no session cookies, and is byte-identical to what the user will keep.
  const job = jobForItem(item);
  if (job) {
    const file = await openJobFile(job).catch(() => null);
    if (token !== peek.token) return true;
    if (file) {
      const ts = await looksLikeTs(job, file);
      if (token !== peek.token) return true;
      if (ts) {
        const playlist = tsPlaylist(file, num(job.duration) || num(job.recordedSec));
        peek.urls.push(playlist.segment, playlist.playlist);
        attachPeekHls(media, playlist.playlist, token, () => peekFallback(row, source, media, token));
      } else {
        const url = URL.createObjectURL(file);
        peek.urls.push(url);
        media.src = url;
        media.play().catch(() => {});
      }
      return true;
    }
  }

  if (source.kind === "hls") {
    // 2. A media playlist: the manifest and a few spaced segments come through
    //    the panel, which is what makes a cookie- or referer-guarded stream play.
    //    A clicked window wants the whole thing, so montage is off.
    const local = await lzLocalHls(ctx, source.url, 0, !peek.full);
    if (token !== peek.token) return true;
    if (!local) return false;
    attachPeekHls(media, local, token, () => peekFallback(row, source, media, token));
    return true;
  }

  // 3. A direct file: preview its HEAD only, never the whole thing. A multi-GB
  //    MP4 must not be pulled across the wire just to hover it; the head plays
  //    as a short clip, and the site's own URL is the fallback when the head
  //    cannot stand alone (a `moov` atom at the end of the file). A clicked
  //    window takes the file whole instead.
  const local = await lzLocalFile(ctx, source.url, !peek.full);
  if (token !== peek.token) return true;
  if (!local) return false;
  if (local.playlist) {
    attachPeekHls(media, local.playlist, token, () => peekFallback(row, source, media, token));
    return true;
  }
  media.src = local.url;
  media.play().catch(() => {});
  return true;
}

/** Ceiling for one preview/preview-segment fetch, so a stalled host cannot hold a slot. */
const LZ_FETCH_TIMEOUT_MS = 6000;

/** Plain request first, credentials only when the host insists — the same rule
 *  the downloader follows, so a grab cannot leak anything the download does not
 *  already send. `ctx` carries the AbortController and the live token of the
 *  consumer (a peek, or the thumbnail queue). */
async function lzFetch(ctx, url, options) {
  const opts = options || {};
  const timeoutMs = num(opts.timeoutMs) || LZ_FETCH_TIMEOUT_MS;
  // A per-request timeout: a host that accepts the TCP connection and then goes
  // silent would otherwise hold a thumbnail/peek slot until the whole grab
  // deadline, making the list trickle in.
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  let timer = 0;
  let outerAbort = null;
  if (ctx.ctrl && ctx.ctrl.signal) {
    if (ctx.ctrl.signal.aborted) {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    }
    outerAbort = () => ac && ac.abort();
    ctx.ctrl.signal.addEventListener("abort", outerAbort, { once: true });
  }
  const outer = ctx.ctrl ? ctx.ctrl.signal : null;
  let signal = outer;
  if (ac) {
    timer = setTimeout(() => ac.abort(), timeoutMs);
    signal = outer && typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function"
      ? AbortSignal.any([outer, ac.signal])
      : ac.signal;
  }
  const init = {
    cache: "default",
    credentials: "omit",
    redirect: "follow",
    signal: signal || undefined,
  };
  if (opts.range) init.headers = { Range: opts.range };
  try {
    let res = await fetch(url, init);
    if (res.status === 401 || res.status === 403) {
      init.credentials = "include";
      res = await fetch(url, init);
    }
    return res;
  } finally {
    clearTimeout(timer);
    if (outerAbort && ctx.ctrl && ctx.ctrl.signal) {
      ctx.ctrl.signal.removeEventListener("abort", outerAbort);
    }
  }
}

/** Pull a body into a blob, never exceeding `cap` bytes: a grab must not be
 *  able to download a gigabyte in the background. */
async function lzReadCapped(ctx, res, cap) {
  const type = (res.headers.get("content-type") || "").split(";")[0].trim();
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  if (!reader) {
    const buf = await res.arrayBuffer();
    return new Blob([buf.slice(0, cap)], { type });
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      if (!ctx.alive()) break;
      const value = step.value;
      if (!value || !value.byteLength) continue;
      const room = cap - total;
      if (room <= 0) break;
      chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
      total += Math.min(value.byteLength, room);
      if (total >= cap) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch (e) {
      /* already closed */
    }
  }
  return new Blob(chunks, { type });
}

/** "length@offset" / "length" (an HLS byte range) as an HTTP Range header. A
 *  missing offset means "wherever the previous range ended". */
function hlsRange(raw, cursor) {
  const parts = str(raw).split("@");
  const length = num(parts[0]);
  if (!length) return null;
  const start = parts.length > 1 ? num(parts[1]) : cursor;
  if (start < 0) return null;
  return { header: `bytes=${start}-${start + length - 1}`, end: start + length - 1 };
}

async function lzBlobLooksTs(blob) {
  if (!blob || blob.size < 377) return false;
  try {
    const head = new Uint8Array(await blob.slice(0, 377).arrayBuffer());
    return head[0] === 0x47 && head[188] === 0x47;
  } catch (e) {
    return false;
  }
}

async function lzText(ctx, url) {
  const res = await lzFetch(ctx, url).catch(() => null);
  if (!res || !res.ok || !ctx.alive()) return "";
  try {
    return await res.text();
  } catch (e) {
    return "";
  }
}

/** One segment (or init segment) as a blob URL, registered for revocation. */
async function lzSegmentUrl(ctx, url, range) {
  const res = await lzFetch(ctx, url, { range }).catch(() => null);
  if (!res || !ctx.alive()) return "";
  if (!res.ok && res.status !== 206) return "";
  const blob = await lzReadCapped(ctx, res, PEEK_MAX_BYTES);
  if (!ctx.alive() || !blob.size) return "";
  const objectUrl = URL.createObjectURL(blob);
  ctx.urls.push(objectUrl);
  return objectUrl;
}

/**
 * Pick a handful of EVENLY SPACED segments, so a preview shows the whole video
 * — start, middle and end — instead of only its first seconds. Falls back to a
 * straight head when the playlist carries no usable durations.
 */
function spacedSegments(segments, count) {
  const n = Math.max(1, Math.min(8, Math.round(count) || 1));
  const spans = segments.map((segment, index) => ({ segment, index, d: num(segment.duration) }));
  const total = spans.reduce((sum, s) => sum + s.d, 0);
  if (!(total > 0) || spans.length <= n) return segments.slice(0, Math.max(n, PEEK_SEGMENTS));
  const times = sceneTimes(total, n);
  const picked = new Set();
  let acc = 0;
  let cursor = 0;
  for (const t of times) {
    while (cursor < spans.length - 1 && acc + spans[cursor].d < t) {
      acc += spans[cursor].d;
      cursor += 1;
    }
    picked.add(spans[cursor].index);
  }
  if (!picked.size) return segments.slice(0, n);
  return [...picked].sort((a, b) => a - b).map((i) => segments[i]);
}

/** Manifest plus the first seconds (or a few spaced scenes) of a remote media
 *  playlist, as a local VOD playlist. Returns "" when the stream cannot be
 *  localized this way (encrypted, no hls.js, no segments) so the caller can
 *  fall back to the remote URL. */
async function lzLocalHls(ctx, url, depth, montage, segmentsWanted = PEEK_SEGMENTS) {
  if ((depth || 0) > 2) return "";
  if (!window.Hls || (window.Hls.isSupported && !window.Hls.isSupported())) return "";
  const text = await lzText(ctx, url);
  if (!ctx.alive() || !text) return "";
  let playlist = null;
  try {
    playlist = parsePlaylist(text, url);
  } catch (e) {
    return "";
  }
  if (!playlist) return "";

  if (playlist.type === "master") {
    const variants = (playlist.variants || []).filter((variant) => variant && variant.uri);
    if (!variants.length) return "";
    // Highest bandwidth wins: a peek has no business being blurry.
    let best = variants[0];
    for (const variant of variants) {
      if (num(variant.bandwidth) > num(best.bandwidth)) best = variant;
    }
    return lzLocalHls(ctx, best.uri, (depth || 0) + 1, montage, segmentsWanted);
  }

  // Encrypted segments need the key dance; the remote path still handles them.
  if (playlist.keys && playlist.keys.length) return "";
  const segments = (playlist.segments || []).filter((segment) => segment && segment.uri);
  if (!segments.length) return "";
  const headCount = Math.max(1, Math.round(num(segmentsWanted) || PEEK_SEGMENTS));
  const wanted = playlist.isLive
    ? segments.slice(-headCount)
    : montage
      ? spacedSegments(segments, MONTAGE_SCENES)
      : segments.slice(0, headCount);

  const body = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(num(playlist.targetDuration) || 6))}`,
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];
  const init = segments.find((segment) => segment.map);
  if (init) {
    const initUrl = await lzSegmentUrl(ctx, init.map, "");
    if (!ctx.alive()) return "";
    if (!initUrl) return "";
    body.push(`#EXT-X-MAP:URI="${initUrl}"`);
  }
  // Fetch the wanted segments concurrently (bounded) instead of one by one:
  // a 4-scene montage used to be four sequential round trips, which made a
  // hover or thumbnail feel stuck for seconds on a slow link.
  const segmentPlans = [];
  let cursor = 0;
  for (const segment of wanted) {
    let range = "";
    if (segment.byteRange) {
      const parsed = hlsRange(segment.byteRange, cursor);
      if (!parsed) return "";
      range = parsed.header;
      cursor = parsed.end + 1;
    }
    segmentPlans.push({ segment, range });
  }
  const fetched = new Array(segmentPlans.length).fill("");
  let nextIdx = 0;
  const workers = Math.min(4, segmentPlans.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= segmentPlans.length) return;
        if (!ctx.alive()) return;
        const { segment, range } = segmentPlans[idx];
        fetched[idx] = await lzSegmentUrl(ctx, segment.uri, range);
      }
    })
  );
  if (!ctx.alive()) return "";
  for (let i = 0; i < segmentPlans.length; i++) {
    const u = fetched[i];
    if (!u) return "";
    body.push(`#EXTINF:${(num(segmentPlans[i].segment.duration) || 1).toFixed(3)},`);
    body.push(u);
  }
  body.push("#EXT-X-ENDLIST", "");
  const blobUrl = URL.createObjectURL(new Blob([body.join("\n")], { type: "application/vnd.apple.mpegurl" }));
  ctx.urls.push(blobUrl);
  return blobUrl;
}

/** A direct media file. `headOnly` fetches just its opening bytes (one Range
 *  request), which is all a hover preview needs; otherwise it is taken whole
 *  when small enough. Returns null to mean "stream it from its own URL instead". */
async function lzLocalFile(ctx, url, headOnly) {
  const cap = headOnly ? PEEK_HEAD_BYTES : PEEK_MAX_BYTES;
  const res = await lzFetch(ctx, url, headOnly ? { range: `bytes=0-${cap - 1}` } : undefined).catch(() => null);
  if (!res || !ctx.alive() || (!res.ok && res.status !== 206)) return null;
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type && !/^(video|audio|application)\//.test(type)) return null;
  const size = num(res.headers.get("content-length"));
  // Whole-file mode: a truncated file is worse than no file: anything bigger than
  // the cap plays from its own URL, where the element can range-request what it
  // needs. Head-only mode always truncates on purpose.
  if (!headOnly && size && size > cap) return null;
  let blob = await lzReadCapped(ctx, res, cap);
  if (!ctx.alive() || !blob.size) return null;
  if (await lzBlobLooksTs(blob)) {
    if (!ctx.alive()) return null;
    // Keep whole 188-byte packets: a torn packet at the end upsets the demuxer.
    const aligned = blob.size - (blob.size % 188);
    if (aligned > 0 && aligned < blob.size) blob = blob.slice(0, aligned);
    const playlist = tsPlaylist(blob, Math.max(2, Math.round(aligned / 128000)));
    ctx.urls.push(playlist.segment, playlist.playlist);
    return { playlist: playlist.playlist };
  }
  const objectUrl = URL.createObjectURL(blob);
  ctx.urls.push(objectUrl);
  return { url: objectUrl };
}

function attachPeekHls(media, url, token, onFail) {
  const Hls = window.Hls;
  if (!Hls) return false;
  if (Hls.isSupported && !Hls.isSupported()) return false;
  let instance;
  try {
    instance = new Hls({
      enableWorker: false,
      lowLatencyMode: false,
      maxBufferLength: 6,
      backBufferLength: 0,
    });
  } catch (e) {
    if (token === peek.token) (onFail || peekStop)();
    return false;
  }
  peek.hls = instance;
  instance.on(Hls.Events.ERROR, (_event, data) => {
    if (token !== peek.token) return;
    if (data && data.fatal) (onFail || peekStop)();
  });
  // MEDIA_ATTACHED is dispatched once the media element is bound; loading the
  // manifest before that is the classic hls.js footgun, so the order is fixed.
  instance.on(Hls.Events.MEDIA_ATTACHED, () => {
    if (token !== peek.token) return;
    instance.loadSource(url);
  });
  instance.on(Hls.Events.MANIFEST_PARSED, () => {
    if (token !== peek.token) return;
    media.play().catch(() => {});
  });
  instance.attachMedia(media);
  return true;
}

function finishedJobFor(url) {
  const wanted = str(url);
  if (!wanted) return null;
  return (
    jobs.find((job) => job.state === "done" && str(job.url) === wanted) ||
    jobs.find(
      (job) =>
        job.state === "done" &&
        Array.isArray(job.variants) &&
        job.variants.some((variant) => variant && str(variant.uri) === wanted)
    ) ||
    null
  );
}

/**
 * The best finished download for an item, by URL or — for a capture job, which
 * has no URL of its own — by the job id its throwaway item carries.
 */
function jobForItem(item) {
  if (!item) return null;
  const byUrl = finishedJobFor(item.url);
  if (byUrl) return byUrl;
  const id = str(item.id);
  if (/^job_/.test(id)) {
    const jid = id.slice(4);
    return jobs.find((job) => job.id === jid && job.state === "done") || null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// OPFS access (finished files) — read only, no writes from the panel
// ---------------------------------------------------------------------------

let opfsRootPromise = null;

function opfsRoot() {
  if (!opfsRootPromise) {
    opfsRootPromise = navigator.storage
      .getDirectory()
      .then((root) => root.getDirectoryHandle(OPFS_ROOT, { create: false }))
      .catch(() => null);
  }
  return opfsRootPromise;
}

async function openJobFile(job) {
  if (!job || !job.id) return null;
  const root = await opfsRoot();
  if (!root) return null;
  try {
    const handle = await root.getFileHandle(`${job.id}.bin`, { create: false });
    return await handle.getFile();
  } catch (e) {
    return null;
  }
}

async function looksLikeTs(job, file) {
  const format = String(
    (job.output && job.output.format) || job.format || job.planFormat || ""
  ).toLowerCase();
  if (format) return format === "ts" || format === "mpegts" || format === "m2ts";
  const name = String((job.output && job.output.filename) || job.filename || "");
  if (/\.(ts|m2ts)$/i.test(name)) return true;
  if (/\.(mp4|m4v|webm|mkv|mov)$/i.test(name)) return false;
  try {
    const head = new Uint8Array(await file.slice(0, 377).arrayBuffer());
    return head.length > 188 && head[0] === 0x47 && head[188] === 0x47;
  } catch (e) {
    return false;
  }
}

/** Chrome cannot play raw MPEG-TS from a blob URL, so a one-segment VOD
 *  playlist hands the file to hls.js instead. The player itself never sees
 *  these URLs; the panel owns and revokes them. */
function tsPlaylist(file, seconds) {
  const segment = URL.createObjectURL(file);
  const target = Math.max(1, Math.ceil(num(file.size) / 200000) * 2);
  const span = Math.max(1, Math.round(num(seconds) * 10) / 10);
  const body = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    `#EXT-X-TARGETDURATION:${Math.max(target, Math.ceil(span))}`,
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXTINF:${span},`,
    segment,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
  const playlist = URL.createObjectURL(new Blob([body], { type: "application/vnd.apple.mpegurl" }));
  return { playlist, segment };
}

// ---------------------------------------------------------------------------
// The screening room
// ---------------------------------------------------------------------------

function ensurePlayer(live) {
  if (player && playerLive === !!live) return player;
  if (player) {
    try {
      player.destroy();
    } catch (e) {
      /* already gone */
    }
    player = null;
  }
  const host = el.previewStage;
  host.textContent = "";
  player = createPlayer(host, {
    watermark: true,
    autoPlay: true,
    live: !!live,
    onError: (info) => {
      if (!previewOpen) return;
      if (!info || !info.message) return;
      // The player draws its own error state; the note line carries the detail.
      setText(el.previewNote, info.message);
    },
  });
  playerLive = !!live;
  tagPlayerVideo();
  return player;
}

/** `#preview-video` is part of the panel's public shape: the acceptance suite
 *  and the watermark host lookup both reach for that id. */
function tagPlayerVideo() {
  if (!player) return null;
  const node = player.element();
  if (!node) return null;
  if (node.id !== "preview-video") node.id = "preview-video";
  return node;
}

function openPreviewFor(row) {
  const item = row && row.item;
  if (!item) return;
  if (activeRow && activeRow !== row) activeRow.li.classList.remove("is-expanded");
  activeRow = row;
  row.li.classList.add("is-expanded");
  openPreview(row);
}

async function openPreview(row) {
  const item = row.item;
  if (!item || item.status === "gone") return;
  const token = ++previewSeq;
  previewOpen = true;
  el.preview.hidden = false;
  // Remember what had focus so closing returns the user to the row they opened.
  previewReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  setTimeout(() => el.previewClose && el.previewClose.focus(), 0);
  setHidden(el.previewMsg, true);
  setText(el.previewTitle, itemTitle(item));
  setText(el.previewNote, STR.prepLoading);

  const live = !!row.live;
  let mounted = false;

  // 1. A finished download: offline, no session, exactly the kept bytes.
  const job = live ? null : jobForItem(item);
  if (job) {
    const file = await openJobFile(job).catch(() => null);
    if (token !== previewSeq) return;
    if (file) {
      const ts = await looksLikeTs(job, file);
      if (token !== previewSeq) return;
      if (ts) {
        const playlist = tsPlaylist(file, num(job.duration) || num(job.recordedSec));
        mountPreview(token, { type: "hls", url: playlist.playlist }, STR.prepFromFile, live, [playlist.playlist, playlist.segment]);
      } else {
        const url = URL.createObjectURL(file);
        mountPreview(token, { type: "blob", url }, STR.prepFromFile, live, [url]);
      }
      mounted = true;
    }
  }

  if (mounted) return;

  // 2. The network source, with the variant list resolved first so the quality
  //    picker and the preview agree.
  if (isPlaylistItem(item)) {
    await ensureVariants(row);
    if (token !== previewSeq) return;
  }

  if (isDrm(row)) {
    previewMessage(STR.drmBlocked);
    return;
  }

  const chosen = selectedVariant(row.refs.variant);
  const url = chosen ? chosen.uri : str(item.url);
  if (!url) {
    previewMessage(STR.noUrl);
    return;
  }

  const kind = kindOf(item);
  if (kind === "dash") {
    previewMessage(STR.dashNoPreview);
    return;
  }
  if (kind === "hls" || isM3u8(url)) {
    if (!window.Hls || (window.Hls.isSupported && !window.Hls.isSupported())) {
      previewMessage(STR.hlsMissing);
      return;
    }
    mountPreview(token, { type: "hls", url }, row.live ? STR.previewLive : STR.prepNetwork, live, []);
    return;
  }
  if (extOf(url) === "ts") {
    previewMessage(STR.tsNoPreview);
    return;
  }
  mountPreview(token, { type: "progressive", url }, STR.prepNetwork, live, []);
}

function mountPreview(token, source, note, live, urls) {
  if (token !== previewSeq) {
    for (const url of urls) URL.revokeObjectURL(url);
    return;
  }
  let instance;
  try {
    instance = ensurePlayer(live);
  } catch (e) {
    for (const url of urls) URL.revokeObjectURL(url);
    previewMessage(STR.previewFailed);
    return;
  }
  releasePreviewUrls();
  previewUrls = urls.slice();
  setHidden(el.previewMsg, true);
  setText(el.previewNote, note || "");
  tagPlayerVideo();
  instance.load(source).then(() => {
    if (token === previewSeq) tagPlayerVideo();
  });
}

function previewMessage(text) {
  setText(el.previewMsg, text);
  setHidden(el.previewMsg, false);
  setText(el.previewNote, "");
  if (player) player.unload();
  releasePreviewUrls();
}

function releasePreviewUrls() {
  for (const url of previewUrls) URL.revokeObjectURL(url);
  previewUrls = [];
}

function closePreview() {
  if (!previewOpen) return;
  previewOpen = false;
  previewSeq += 1;
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  if (player) player.unload();
  releasePreviewUrls();
  el.preview.hidden = true;
  setHidden(el.previewMsg, true);
  setText(el.previewNote, "");
  if (activeRow) {
    activeRow.li.classList.remove("is-expanded");
    activeRow = null;
  }
  // Return focus to whatever opened the room, so the keyboard is not lost.
  const back = previewReturnFocus;
  previewReturnFocus = null;
  if (back && back.isConnected) {
    try {
      back.focus();
    } catch {
      /* gone */
    }
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

const RUNNING = new Set(["queued", "resolving", "downloading", "verifying", "finalizing"]);
const FINISHED = new Set(["done", "failed", "paused", "interrupted", "unsupported"]);
/** States that fold away once they stop being news: a finished download is a
 *  record, not a task. Failures and pauses stay visible because they still ask
 *  for something (a retry, a resume). */
const FOLDABLE = new Set(["done", "unsupported"]);

function isRunning(job) {
  return !!job && RUNNING.has(job.state);
}

function jobTitle(job) {
  const name = str(job.name) || str(job.filename);
  if (name) return name;
  const title = str(job.title).trim();
  if (title) return title;
  const file = fileNameOf(job.url);
  if (file) return file;
  return hostOf(job.url) || STR.untitled;
}

function jobPercent(job) {
  const progress = job.progress || {};
  const total = num(progress.segmentsTotal) || num(job.segmentsTotal);
  const done = num(progress.segmentsDone) || num(job.segmentsDone);
  if (total > 0) return clamp((done / total) * 100, 0, 100);
  if (job.state === "done") return 100;
  const received = num(progress.bytesReceived) || num(job.bytes);
  const all = num(progress.bytesTotal) || num(job.totalBytes);
  if (all > 0) return clamp((received / all) * 100, 0, 100);
  if (num(progress.percent) > 0) return clamp(num(progress.percent), 0, 100);
  return null;
}

function jobBadge(job) {
  // An expired URL that is being re-detected is not a dead end; say so instead
  // of flashing the red "failed" badge while the recovery runs. The flag — not
  // `recoverAttempts` — is what says the rescue is *running*: once it has been
  // spent the job is at rest, and a rest that still read "recovering" told the
  // user to wait for something that was never going to happen.
  if (job.state === "failed" && job.recovering) return { text: STR.jobRecovering, tone: "is-info" };
  if (job.stopping) return { text: job.live ? STR.jobLive : STR.jobFinalizing, tone: "is-run" };
  switch (job.state) {
    case "queued":
      return { text: STR.jobQueued, tone: "is-idle" };
    case "resolving":
      return { text: STR.jobResolving, tone: "is-info" };
    case "downloading":
      return job.live ? { text: STR.jobLive, tone: "is-run" } : { text: STR.jobDownloading, tone: "is-run" };
    case "verifying":
      return { text: STR.jobVerifying, tone: "is-run" };
    case "finalizing":
      return { text: STR.jobFinalizing, tone: "is-run" };
    case "done":
      return job.live ? { text: STR.jobLiveDone, tone: "is-ok" } : { text: STR.jobDone, tone: "is-ok" };
    case "paused":
      return { text: STR.jobPaused, tone: "is-warn" };
    case "interrupted":
      return { text: STR.jobInterrupted, tone: "is-warn" };
    case "failed":
      return { text: STR.jobFailed, tone: "is-bad" };
    case "unsupported":
      return { text: STR.jobUnsupported, tone: "is-bad" };
    default:
      return { text: str(job.state), tone: "is-idle" };
  }
}

function jobMeta(job) {
  const parts = [];
  const percent = jobPercent(job);
  const total = num(job.segmentsTotal) || num((job.progress || {}).segmentsTotal);
  const done = num(job.segmentsDone) || num((job.progress || {}).segmentsDone);

  if (job.live && num(job.recordedSec) > 0) parts.push(fmtDuration(job.recordedSec));
  if (total > 0) parts.push(`${done}/${total}`);
  if (percent != null && percent < 100) parts.push(`${Math.floor(percent)}%`);

  const bytes = fmtBytes(num(job.bytes) || num((job.progress || {}).bytesReceived));
  if (bytes) parts.push(bytes);
  const speed = isRunning(job) ? fmtSpeed(job.speed) : "";
  if (speed) parts.push(speed);

  if (job.state === "done") {
    const format = str((job.output && job.output.format) || job.format || job.planFormat);
    if (format) parts.push(format);
    const duration = fmtDuration(job.duration);
    if (duration) parts.push(duration);
  }
  return parts.join(" · ");
}

function jobNote(job) {
  if (job.stopping) return STR.liveStopping;
  // Only while the rescue is genuinely in flight. A job whose one rescue has
  // already run and failed falls through to the reason below, so the row states
  // what went wrong instead of promising a retry that will not come.
  if (job.state === "failed" && job.recovering) return STR.recoveringNote;
  if (job.state === "failed" || job.state === "unsupported") {
    const code = job.error && job.error.code ? String(job.error.code) : "";
    return ERR_FA[code] || STR.failedRetry;
  }
  if (job.state === "paused") {
    return job.live ? STR.liveNoResume : STR.pausedNote;
  }
  if (job.state === "interrupted") {
    return job.live ? STR.liveNoResume : STR.interruptedNote;
  }
  if (job.state === "downloading" && job.live) {
    const at = fmtDuration(job.recordedSec);
    return at ? STR.liveRecording(at) : "";
  }
  if (job.state === "done") {
    if (job.mergeFailed) return STR.mergeFailedNote;
    if (job.mergeSkipped) return STR.mergeSkippedNote;
    if (job.live) {
      const at = fmtDuration(job.recordedSec);
      return at ? STR.liveSaved(at) : "";
    }
  }
  return "";
}

function jobError(job) {
  const error = job.error;
  if (!error) return "";
  if (typeof error === "string") return error;
  const code = str(error.code);
  const message = str(error.message);
  if (code && message) return `${code} · ${message}`;
  return code || message;
}

function createJobRow(key) {
  const frag = el.tplJob.content.cloneNode(true);
  const li = frag.querySelector(".job");
  li.dataset.key = key;

  const actions = li.querySelector(".job__actions");
  const removeBtn = li.querySelector(".remove-btn");
  const previewBtn = document.createElement("button");
  previewBtn.type = "button";
  previewBtn.className = "btn btn--tiny";
  previewBtn.dataset.act = "preview";
  previewBtn.textContent = STR.actPreview;
  if (removeBtn && removeBtn.parentNode) removeBtn.parentNode.insertBefore(previewBtn, removeBtn);
  else actions.appendChild(previewBtn);

  const row = {
    key,
    li,
    job: null,
    refs: {
      name: li.querySelector(".job__name"),
      badge: li.querySelector("[data-badge]"),
      rail: li.querySelector("[data-rail]"),
      fill: li.querySelector("[data-fill]"),
      meta: li.querySelector("[data-meta]"),
      note: li.querySelector("[data-note]"),
      err: li.querySelector("[data-err]"),
      actions,
      previewBtn,
      resumeBtn: li.querySelector(".resume-btn"),
      cancelBtn: li.querySelector(".cancel-btn"),
      openBtn: li.querySelector(".open-btn"),
      revealBtn: li.querySelector(".reveal-btn"),
      retryBtn: li.querySelector(".retry-btn"),
      removeBtn,
    },
    railMode: "",
    ticks: 0,
  };

  actions.addEventListener("click", (event) => onJobAction(row, event));
  return row;
}

function updateJobRow(row, job) {
  row.job = job;
  const state = str(job.state) || "queued";
  if (row.li.dataset.state !== state) row.li.dataset.state = state;
  if (row.li.dataset.kind !== str(job.kind)) row.li.dataset.kind = str(job.kind);

  setText(row.refs.name, jobTitle(job));
  setTitle(row.refs.name, str(job.url));

  const badge = jobBadge(job);
  const badgeSig = `${badge.text}|${badge.tone}`;
  if (row.refs.badge.dataset.sig !== badgeSig) {
    row.refs.badge.dataset.sig = badgeSig;
    row.refs.badge.className = `badge ${badge.tone}`.trim();
    row.refs.badge.textContent = badge.text;
  }

  setText(row.refs.meta, jobMeta(job));
  const note = jobNote(job);
  setText(row.refs.note, note);
  setHidden(row.refs.note, !note);

  const error = jobError(job);
  setText(row.refs.err, error);
  setHidden(row.refs.err, !error);

  renderRail(row, job);
  renderJobActions(row, job);
}

function renderRail(row, job) {
  const rail = row.refs.rail;
  if (!rail) return;

  const total = num(job.segmentsTotal) || num((job.progress || {}).segmentsTotal);
  const done = num(job.segmentsDone) || num((job.progress || {}).segmentsDone);
  const percent = jobPercent(job);
  const live = !!job.live;

  // A live recording has no total to divide, so it cannot show a percentage:
  // the tape crawls instead of filling, and only while the capture runs.
  const liveTape = live && !total && isRunning(job);
  if (rail.classList.contains("is-live") !== liveTape) rail.classList.toggle("is-live", liveTape);

  setHidden(rail, live && !total && !liveTape);
  // Screen readers get the same number the rail shows visually.
  const ariaNow = percent == null ? 0 : Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
  setAttr(rail, "aria-valuenow", liveTape ? "0" : String(ariaNow));
  if (liveTape) setAttr(rail, "aria-valuetext", "recording");
  else setAttr(rail, "aria-valuetext", `${ariaNow}%`);
  if (liveTape) return;

  // Tick mode draws one mark per segment, so the rail reads as a capture strip.
  // It only makes sense while there are few enough segments to count.
  const tickMode = !live && total > 0 && total <= TICK_LIMIT;

  if (!tickMode) {
    if (row.railMode !== "fill") {
      row.railMode = "fill";
      row.ticks = 0;
      rail.textContent = "";
      rail.appendChild(row.refs.fill);
    }
    const pct = percent == null ? 0 : Math.round(percent * 10) / 10;
    if (rail.style.getPropertyValue("--pct") !== String(pct)) rail.style.setProperty("--pct", String(pct));
    return;
  }

  if (row.railMode !== "ticks" || row.ticks !== total) {
    row.railMode = "ticks";
    row.ticks = total;
    rail.textContent = "";
    for (let i = 0; i < total; i += 1) {
      const tick = document.createElement("span");
      tick.className = "rail__tick";
      rail.appendChild(tick);
    }
  }

  const children = rail.children;
  const active = isRunning(job) ? done : -1;
  for (let i = 0; i < children.length; i += 1) {
    const tick = children[i];
    const isDone = i < done;
    const isActive = i === active;
    if (tick.classList.contains("is-done") !== isDone) tick.classList.toggle("is-done", isDone);
    if (tick.classList.contains("is-active") !== isActive) tick.classList.toggle("is-active", isActive);
  }
}

function renderJobActions(row, job) {
  const running = isRunning(job);
  const done = job.state === "done";
  const failed = job.state === "failed";
  const resumable = job.state === "paused" || job.state === "interrupted";
  // A live recording has nothing to resume later, so its stop control saves the
  // file instead of parking the job — and it has to say so.
  const liveStop = running && isLiveJob(job);

  setHidden(row.refs.cancelBtn, !running);
  setHidden(row.refs.resumeBtn, !resumable);
  setHidden(row.refs.retryBtn, !(failed && !job.live));
  setHidden(row.refs.openBtn, !done);
  setHidden(row.refs.revealBtn, !done);
  // Remove is offered once the job no longer owns the worker: deleting a running
  // record would strand its file (the offscreen download still lands on disk)
  // and leave a row-less entry behind. Stop it first, then discard it.
  setHidden(row.refs.removeBtn, running);
  setHidden(row.refs.previewBtn, !(done || (!job.live && job.url)));

  // The control only exists while the job runs, and its label has to match what it
  // does: a live recording is finished and saved, a VOD download stops and stays
  // resumable — calling that "لغو" made a resumable job look discarded. Once the
  // stop has been accepted the same button has nothing left to do, so it says so
  // and goes quiet instead of inviting a second click.
  const stopping = running && job.stopping === true;
  setText(
    row.refs.cancelBtn,
    stopping ? STR.actStopping : liveStop ? STR.actStop : STR.actPause
  );
  setTitle(
    row.refs.cancelBtn,
    stopping ? STR.actStoppingHint : liveStop ? STR.actStop : STR.actPauseHint
  );
  row.refs.cancelBtn.disabled = stopping;
  if (resumable && job.live) setTitle(row.refs.resumeBtn, STR.liveNoResume);
  else setTitle(row.refs.resumeBtn, "");
  setTitle(row.refs.openBtn, STR.actOpen);
  setTitle(row.refs.revealBtn, STR.actReveal);
  setTitle(row.refs.retryBtn, STR.actRetry);
  setTitle(row.refs.removeBtn, STR.actRemove);
}

/** A live recording carries kind "live"; older records may only carry `live`. */
function isLiveJob(job) {
  return !!job && (job.kind === "live" || job.live === true);
}

function onJobAction(row, event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const button = target.closest("button");
  if (!button) return;
  const job = row.job;
  if (!job) return;

  if (button.classList.contains("cancel-btn")) return void cancelJob(job, button);
  if (button.classList.contains("resume-btn")) return void resumeJob(job, button);
  if (button.classList.contains("retry-btn")) return void resumeJob(job, button);
  if (button.classList.contains("open-btn")) return void openSaved(job);
  if (button.classList.contains("reveal-btn")) return void revealSaved(job);
  if (button.classList.contains("remove-btn")) return void removeJob(job);
  if (button.dataset.act === "preview") return void openJobPreview(job);
  return undefined;
}

async function cancelJob(job, button) {
  button.setAttribute("aria-busy", "true");
  const res = await send({ type: "CANCEL_JOB", jobId: job.id });
  button.removeAttribute("aria-busy");
  if (!res || res.ok === false) showToast((res && res.error) || STR.oops);
  scheduleJobsRefresh();
}

async function resumeJob(job, button) {
  button.setAttribute("aria-busy", "true");
  const res = await send({ type: "RESUME_JOB", jobId: job.id });
  button.removeAttribute("aria-busy");
  if (!res || res.ok === false) {
    showToast((res && res.error) || STR.oops);
    // The refusal also moved the stored job (back to `failed`, with its
    // reason), so the row has to be re-read: leaving it as it was made the
    // retry look as if the press had never happened.
    scheduleJobsRefresh();
    return;
  }
  if (res.job) upsertJob(res.job);
  scheduleJobsRefresh();
}

async function openSaved(job) {
  if (!job.downloadId) {
    showToast(STR.fileMissing);
    return;
  }
  try {
    await chrome.downloads.open(job.downloadId);
  } catch (e) {
    if (INVALIDATED_RE.test((e && e.message) || String(e))) noteContextLost();
    else showToast(STR.fileMissing);
  }
}

async function revealSaved(job) {
  if (!job.downloadId) {
    showToast(STR.fileMissing);
    return;
  }
  try {
    await chrome.downloads.show(job.downloadId);
  } catch (e) {
    showToast(STR.fileMissing);
  }
}

async function removeJob(job) {
  const res = await send({ type: "DELETE_JOB", jobId: job.id });
  if (!res || res.ok === false) {
    showToast((res && res.error) || STR.oops);
    return;
  }
  jobs = jobs.filter((entry) => entry.id !== job.id);
  renderJobs();
}

async function openJobPreview(job) {
  if (job.state !== "done") {
    const url = str(job.url);
    if (!url) {
      showToast(STR.noUrl);
      return;
    }
  }
  const row = itemRows.get(itemKeyForJob(job));
  if (row && row.item) {
    openPreviewFor(row);
    return;
  }
  // No scan row behind this job (the panel was reopened, the tab is gone):
  // build a throwaway row so the same preview path handles it.
  const item = {
    id: `job_${job.id}`,
    url: str(job.url),
    title: jobTitle(job),
    kind: str(job.kind),
    variants: Array.isArray(job.variants) ? job.variants : [],
    duration: num(job.duration),
    live: !!job.live,
  };
  const temp = createItemRow(itemKey(item));
  temp.item = item;
  // A capture job is "live" only while it records; once done its bytes are on
  // disk, so it must take the finished-file path rather than the live one.
  temp.live = !!job.live && job.state !== "done";
  if (temp.live && temp.refs.liveBtn) temp.refs.liveBtn.hidden = true;
  openPreviewFor(temp);
}

function itemKeyForJob(job) {
  return str(job.itemId) || str(job.url);
}

function upsertJob(job) {
  if (!job || !job.id) return;
  const index = jobs.findIndex((entry) => entry.id === job.id);
  if (index >= 0) {
    const prev = jobs[index];
    // A stale update must never roll back a newer terminal/revision record.
    if (
      num(job.revision) > 0 &&
      num(prev.revision) > 0 &&
      num(job.revision) < num(prev.revision)
    ) {
      return;
    }
    const merged = { ...prev, ...job };
    if (job.progress && prev.progress) merged.progress = { ...prev.progress, ...job.progress };
    jobs[index] = merged;
  } else {
    jobs.push(job);
  }
  jobs.sort((a, b) => num(b.createdAt) - num(a.createdAt));
}

function renderJobs() {
  const keep = new Set();
  for (const job of jobs) {
    const key = str(job.id);
    if (!key) continue;
    keep.add(key);
    let row = jobRows.get(key);
    if (!row) {
      row = createJobRow(key);
      row.li.hidden = true;
      jobRows.set(key, row);
      el.jobs.appendChild(row.li);
    }
    updateJobRow(row, job);
  }
  for (const [key, row] of jobRows) {
    if (keep.has(key)) continue;
    row.li.remove();
    jobRows.delete(key);
  }
  orderRows(el.jobs, jobs.map((job) => str(job.id)));
  setHidden(el.jobsEmpty, jobs.length > 0);

  // Old downloads must not bury the queue. The newest few finished rows stay
  // where they are, the rest collapse behind one toggle — present in the DOM,
  // and still counted, so nothing that looks up a job by key breaks.
  let shownFinished = 0;
  let folded = 0;
  for (const job of jobs) {
    const row = jobRows.get(str(job.id));
    if (!row) continue;
    if (!FOLDABLE.has(job.state)) {
      row.li.hidden = false;
      continue;
    }
    if (shownFinished < HISTORY_KEEP) {
      shownFinished += 1;
      row.li.hidden = false;
      continue;
    }
    folded += 1;
    row.li.hidden = !historyOpen;
  }

  const toggle = el.historyToggle;
  if (toggle) {
    // Visible exactly while there is something to fold or unfold.
    setHidden(toggle, !(folded > 0 || historyOpen));
    setAttr(toggle, "aria-pressed", historyOpen ? "true" : "false");
    setText(toggle, historyOpen ? STR.historyHide : STR.historyShow(folded));
  }
  setHidden(el.clearHistory, !jobs.some((job) => FINISHED.has(job.state)));
}

function scheduleJobsRefresh() {
  clearTimeout(jobsTimer);
  jobsTimer = setTimeout(refreshJobs, JOBS_REFRESH_MS);
}

async function refreshJobs() {
  jobsTimer = 0;
  const seq = ++jobsReqSeq;
  const res = await send({ type: "GET_JOBS" });
  if (seq !== jobsReqSeq) return;
  if (!res || !Array.isArray(res.jobs)) return;
  jobsBootstrapped = true;
  setJobs(res.jobs);
  renderJobs();
  renderEngine();
}

function paintJobsSoon() {
  if (jobsFrame || jobsFallback) return;
  jobsFrame = requestAnimationFrame(() => {
    jobsFrame = 0;
    clearTimeout(jobsFallback);
    jobsFallback = 0;
    renderJobs();
    renderEngine();
  });
  // The frame is the cheap path, but a panel that is not the frontmost tab has
  // its animation frames throttled or suspended, and the list must not be left
  // showing jobs storage has already dropped. Whichever lands first paints and
  // cancels the other, so a burst of writes still costs exactly one render.
  jobsFallback = setTimeout(() => {
    jobsFallback = 0;
    cancelAnimationFrame(jobsFrame);
    jobsFrame = 0;
    renderJobs();
    renderEngine();
  }, PAINT_FALLBACK_MS);
}

// ---------------------------------------------------------------------------
// Transient messages — the status bar is the panel's one voice
// ---------------------------------------------------------------------------

let reportUntil = 0;
let reportTimer = 0;

/** A failed action speaks in the status bar and then hands the line back to the
 *  engine. No separate toast surface, no second styling system. */
function showToast(text) {
  let message = str(text).trim();
  if (!message) return;
  if (INVALIDATED_RE.test(message)) {
    noteContextLost();
    message = CONTEXT_LOST_MSG;
  }
  setText(el.engineStatus, message);
  reportUntil = Date.now() + 4200;
  clearTimeout(reportTimer);
  reportTimer = setTimeout(() => {
    reportTimer = 0;
    renderEngine();
  }, 4300);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function parseExceptionLines(value) {
  const out = [];
  for (const line of String(value || "").split(/[\n,]+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      const path = u.pathname.replace(/\/+$/, "") || "/";
      const key = `${u.origin}${path}`;
      if (!out.includes(key)) out.push(key);
    } catch {
      /* ignore invalid line */
    }
  }
  return out.slice(0, 100);
}

function renderLocalExceptions() {
  if (!el.localExceptions) return;
  const list = (settings.localExceptions || []).map((u) => `${u} (فقط محلی / محتاطانه)`);
  el.localExceptions.value = (settings.localExceptions || []).join("\n");
}

function applySettings(next) {
  if (!next || typeof next !== "object") return;
  settings = { ...settings, ...next };
  if (el.localExceptions && document.activeElement !== el.localExceptions) {
    renderLocalExceptions();
  }

  if (el.subfolder && document.activeElement !== el.subfolder) {
    const value = str(settings.subfolder) || "Magpie";
    if (el.subfolder.value !== value) el.subfolder.value = value;
  }
  if (el.concurrency) {
    const value = clamp(Math.round(num(settings.concurrency) || 4), 1, 8);
    if (el.concurrency.value !== String(value)) el.concurrency.value = String(value);
    setText(el.concurrencyOut, String(value));
  }
  if (el.liveCap && document.activeElement !== el.liveCap) {
    const value = clamp(Math.round(num(settings.liveMaxSec)), 0, 600);
    if (el.liveCap.value !== String(value)) el.liveCap.value = String(value);
  }
}

function scheduleSettingsSave() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(saveSettings, SETTINGS_DEBOUNCE_MS);
}

async function saveSettings() {
  settingsTimer = 0;
  const next = {
    ...settings,
    subfolder: (el.subfolder && el.subfolder.value.trim()) || "Magpie",
    concurrency: clamp(Math.round(num(el.concurrency && Number(el.concurrency.value)) || 4), 1, 8),
    liveMaxSec: clamp(Math.round(num(el.liveCap && Number(el.liveCap.value))), 0, 600),
    localExceptions: el.localExceptions
      ? parseExceptionLines(el.localExceptions.value)
      : Array.isArray(settings.localExceptions) ? settings.localExceptions : [],
  };
  settings = next;
  const reply = await send({ type: "SET_SETTINGS", settings: next });
  if (reply && !reply.error) settings = { ...settings, ...reply };
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

function normalizeItems(reply) {
  if (!reply || !Array.isArray(reply.items)) {
    scanPending = 0;
    scanPreparing = 0;
    return [];
  }
  // A video is listed only once its preview picture exists.
  const rows = reply.items.filter(visibleItem);
  // Detected but not yet row-worthy: a blob player still waiting for the page
  // to fetch the stream behind it, or an item whose preview picture is still
  // being fetched. Counted for the summary only.
  scanPending = reply.items.filter((i) => i && i.placeholder).length;
  scanPreparing = reply.items.filter((i) => i && visibleItem(i) && !visibleReady(i)).length;
  return rows;
}

async function loadScan() {
  const requestTab = tabId;
  if (requestTab < 0) {
    scanItems = [];
    scanPending = 0;
    scanPreparing = 0;
    return;
  }
  const seq = ++scanReqSeq;
  const reply = await send({ type: "GET_SCAN", tabId: requestTab });
  // A response for a tab the panel no longer follows is always stale.
  if (requestTab !== tabId) return;
  // When a newer loadScan request is in flight, ignore this older one unless
  // the current list is empty and this reply actually carries useful rows.
  const hasRows = !!(reply && Array.isArray(reply.items) && reply.items.length > 0);
  if (seq !== scanReqSeq && scanItems.length > 0) return;
  if (!reply || !Array.isArray(reply.items)) return; // invalid reply must preserve the last good list
  const version = `${reply.updatedAt || 0}:${reply.items.length}:${reply.items.map((i) => `${i.id || ""}@${i.url || ""}:${i.status || ""}`).join("|")}`;
  if (lastScanTab === requestTab && lastScanVersion === version && !hasRows) return;
  lastScanTab = requestTab;
  lastScanVersion = version;
  scanItems = normalizeItems(reply);
}

/** An empty scan is not proof that the page is empty: the tab may predate the
 *  extension, or the worker may have been evicted. Ask once for a fresh pass
 *  before showing "nothing found". */
async function loadScanOrRescan() {
  await loadScan();
  if (tabId < 0 || scanItems.length > 0) return;
  await send({ type: "RESCAN", tabId }).catch(() => null);
  await loadScan();
}

/** Every route into the job list goes through here, so the newest job is always
 *  the top row and a stale copy can never reorder the list behind the user. */
function setJobs(list) {
  jobs = (Array.isArray(list) ? list : [])
    .filter((job) => job && job.id)
    .sort((a, b) => num(b.createdAt) - num(a.createdAt));
}

async function loadJobs() {
  const seq = ++jobsReqSeq;
  const reply = await send({ type: "GET_JOBS" });
  if (seq !== jobsReqSeq) return;
  if (!reply || !Array.isArray(reply.jobs)) return;
  jobsBootstrapped = true;
  setJobs(reply.jobs);
}

async function loadSettings() {
  const reply = await send({ type: "GET_SETTINGS" });
  if (reply && !reply.error) applySettings(reply);
}

/** Interface preferences live in the panel's own corner of local storage: they
 *  describe this window, not the engine, so they never travel to the worker. */
async function loadUiPrefs() {
  try {
    const value = await chrome.storage.local.get(["uiHistory", "uiAside"]);
    historyOpen = !!(value && value.uiHistory === true);
    asideOpen = !!(value && value.uiAside === true);
  } catch (e) {
    historyOpen = false;
    asideOpen = false;
  }
}

/** The tab the user is actually looking at in this panel's window. A non-web
 *  page (chrome://, the new-tab page, a PDF viewer) resolves to -1 on purpose:
 *  showing another tab's finds under this one's title would be a lie. */
async function activeTabForWindow() {
  if (windowId < 0) {
    const own = await chrome.windows.getCurrent().catch(() => null);
    if (own && typeof own.id === "number") windowId = own.id;
  }
  const query = windowId >= 0 ? { active: true, windowId } : { active: true, currentWindow: true };
  const active = await chrome.tabs.query(query).catch(() => []);
  const current = Array.isArray(active) ? active[0] : null;
  if (current && typeof current.id === "number" && /^https?:/i.test(str(current.url))) {
    tabTitle = str(current.title);
    return current.id;
  }
  return -1;
}

async function resolveTab() {
  const params = new URLSearchParams(location.search);
  const raw = params.get("tab");
  if (raw != null && raw !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0) {
      const tab = await chrome.tabs.get(parsed).catch(() => null);
      if (tab) {
        tabTitle = str(tab.title);
        tabPinned = true;
        if (typeof tab.windowId === "number") windowId = tab.windowId;
        return parsed;
      }
    }
  }

  const own = await chrome.windows.getCurrent().catch(() => null);
  if (own && typeof own.id === "number") windowId = own.id;
  return activeTabForWindow();
}

/** Clear everything that belonged to the previous tab before reading the next. */
function resetForTab() {
  peekStop();
  closePreview();
  scanItems = [];
  scanPending = 0;
  scanPreparing = 0;
  lastScanVersion = "";
  lastScanTab = -1;
  scanReqSeq += 1;
  setScanBusy(true);
  dropSkeletons();
  paintSkeletons();
  dropSkeletons();
  renderSummary();
  renderItems();
}

/** Move the panel to whatever tab is active now; a no-op for the same tab. */
async function followActiveTab() {
  if (tabPinned) return false;
  const next = await activeTabForWindow().catch(() => -1);
  if (next === tabId) return false;

  tabId = next;
  resetForTab();
  await loadScanOrRescan().catch(() => {
    scanItems = [];
  });
  dropSkeletons();
  renderSummary();
  renderEngine();
  renderItems();
  setScanBusy(false);
  return true;
}

/** The side panel is window-global, so it has to hear about tab changes itself. */
function watchTabs() {
  if (!contextAlive()) return;
  try {
    chrome.tabs.onActivated.addListener((info) => {
      if (tabPinned || !info) return;
      if (windowId >= 0 && typeof info.windowId === "number" && info.windowId !== windowId) return;
      if (info.tabId === tabId) return;
      void followActiveTab();
    });

    chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => {
      // Same tab, new page: the id survives the navigation but the page it points
      // at does not, so the title and the finds have to be read again.
      if (id !== tabId || !changeInfo) return;
      if (changeInfo.title || changeInfo.status === "complete") {
        tabTitle = str(tab && tab.title) || tabTitle;
        if (changeInfo.status === "complete") {
          peekStop();
          closePreview();
          void loadScanOrRescan()
            .then(() => {
              renderSummary();
              renderItems();
              setScanBusy(false);
            })
            .catch(() => {});
        } else {
          renderSummary();
        }
      }
    });

    chrome.tabs.onRemoved.addListener((id) => {
      if (id !== tabId) return;
      if (tabPinned) {
        tabId = -1;
        tabTitle = "";
        resetForTab();
        setScanBusy(false);
        return;
      }
      tabId = -1;
      void followActiveTab();
    });
  } catch (e) {
    if (INVALIDATED_RE.test((e && e.message) || String(e))) noteContextLost();
  }
}

// ---------------------------------------------------------------------------
// Skeleton rows — the empty state of "we do not know yet"
// ---------------------------------------------------------------------------

function paintSkeletons() {
  dropSkeletons();
  const build = (template, list, count, hide) => {
    if (!template || !list) return;
    for (let i = 0; i < count; i += 1) {
      const node = template.content.cloneNode(true);
      const li = node.querySelector("li");
      if (!li) continue;
      li.classList.add("skeleton");
      li.dataset.skel = "1";
      li.dataset.key = `skel_${i}`;
      for (const field of li.querySelectorAll(".item__title, .item__meta, .job__name")) field.textContent = "";
      for (const box of li.querySelectorAll(".item__status")) box.textContent = "";
      for (const node2 of li.querySelectorAll("button, select")) node2.setAttribute("tabindex", "-1");
      for (const hideable of li.querySelectorAll(hide)) hideable.style.visibility = "hidden";
      list.appendChild(li);
    }
  };
  build(el.tplItem, el.items, 3, ".item__actions");
  build(el.tplJob, el.jobs, 2, ".job__actions, .job__rail");
  setHidden(el.itemsEmpty, true);
  setHidden(el.jobsEmpty, true);
}

function dropSkeletons() {
  for (const node of Array.from(document.querySelectorAll("[data-skel]"))) node.remove();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function bind() {
  el.refresh && el.refresh.addEventListener("click", () => rescan());
  el.settingsToggle && el.settingsToggle.addEventListener("click", () => toggleSettings());
  el.previewClose && el.previewClose.addEventListener("click", closePreview);
  el.preview && el.preview.addEventListener("click", (event) => {
    if (event.target === el.preview) closePreview();
  });

  el.subfolder && el.subfolder.addEventListener("input", scheduleSettingsSave);
  el.concurrency &&
    el.concurrency.addEventListener("input", () => {
      setText(el.concurrencyOut, String(clamp(Math.round(num(Number(el.concurrency.value))), 1, 8)));
      scheduleSettingsSave();
    });
  el.liveCap && el.liveCap.addEventListener("input", scheduleSettingsSave);
  el.localExceptions && el.localExceptions.addEventListener("input", scheduleSettingsSave);

  el.clearHistory && el.clearHistory.addEventListener("click", clearHistory);
  el.historyToggle && el.historyToggle.addEventListener("click", toggleHistory);
  el.unavailableToggle && el.unavailableToggle.addEventListener("click", toggleUnavailableShelf);

  document.addEventListener("keydown", onKeydown);
  // A frame grab is one-at-a-time and fed from the scan, but a row that comes
  // into view should not wait for the next scan: nudge the pump on scroll/resize.
  const scroller = document.querySelector(".views");
  if (scroller) scroller.addEventListener("scroll", () => pumpPrep(), { passive: true });
  window.addEventListener("resize", () => pumpPrep());
  window.addEventListener("pagehide", () => {
    peekStop();
    if (player) {
      try {
        player.destroy();
      } catch (e) {
        /* nothing left to release */
      }
      player = null;
    }
    releasePreviewUrls();
  });

  try {
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(onStorageChanged);
    }
  } catch (e) {
    if (INVALIDATED_RE.test((e && e.message) || String(e))) noteContextLost();
  }
}

function toggleSettings(force) {
  const box = el.settings;
  const toggle = el.settingsToggle;
  if (!box) return;
  const open = typeof force === "boolean" ? force : box.hidden;
  box.hidden = !open;
  if (toggle) {
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.setAttribute("aria-controls", "settings");
    toggle.classList.toggle("is-on", open);
  }
  if (open && el.subfolder) el.subfolder.focus({ preventScroll: true });
  if (open && contextAlive()) {
    send({ type: "NETWORK_STATUS" })
      .then((r) => {
        if (!el.networkStatus || !r) return;
        const vpn = r.vpn === "unknown" || !r.vpn ? "نامشخص" : String(r.vpn);
        el.networkStatus.textContent = `وضعیت VPN/پراکسی: ${vpn} — Magpie پورت‌های محلی را اسکن نمی‌کند و تنظیمات پراکسی سیستم یا مرورگر را نمی‌خواند.`;
      })
      .catch(() => {});
  }
}

function onKeydown(event) {
  if (event.defaultPrevented) return;
  const key = event.key;
  if (key === "Escape") {
    if (document.fullscreenElement) return;
    if (el.preview && !el.preview.hidden) {
      event.preventDefault();
      closePreview();
      return;
    }
    if (el.settings && !el.settings.hidden) {
      event.preventDefault();
      toggleSettings(false);
    }
    return;
  }
  // No global single-key shortcuts: the player owns Space/K/J/L while it has
  // focus, and the panel must not steal keys from the variant select.
}

async function rescan() {
  if (tabId < 0) return;
  setScanBusy(true);
  const res = await send({ type: "RESCAN", tabId });
  if (!res || res.ok === false) showToast((res && res.error) || STR.oops);
  await loadScan();
  renderSummary();
  renderItems();
  setScanBusy(false);
}

async function clearHistory() {
  const res = await send({ type: "CLEAR_HISTORY" });
  if (!res || res.ok === false) {
    showToast((res && res.error) || STR.oops);
    return;
  }
  await refreshJobs();
}

/** Unfold or fold the finished-download history. The choice is remembered: a
 *  user who wants their downloads listed should not have to ask twice. */
function toggleHistory() {
  historyOpen = !historyOpen;
  renderJobs();
  if (!contextAlive()) return;
  try {
    const p = chrome.storage.local.set({ uiHistory: historyOpen });
    if (p && p.catch) p.catch(() => {});
  } catch (e) {
    if (INVALIDATED_RE.test((e && e.message) || String(e))) noteContextLost();
  }
}

/** Unfold or fold the shelf of sources whose preview is not ready (or whose
 *  address is dead). Folded by default; the choice is remembered, like history. */
function toggleUnavailableShelf() {
  asideOpen = !asideOpen;
  renderItems();
  if (!contextAlive()) return;
  try {
    const p = chrome.storage.local.set({ uiAside: asideOpen });
    if (p && p.catch) p.catch(() => {});
  } catch (e) {
    if (INVALIDATED_RE.test((e && e.message) || String(e))) noteContextLost();
  }
}

function onRuntimeMessage(msg) {
  if (!msg || !msg.type) return false;
  switch (msg.type) {
    case "SCAN_UPDATED": {
      if (msg.tabId != null && msg.tabId !== tabId) return false;
      if (Array.isArray(msg.items)) {
        // An empty broadcast must not erase rows the panel already holds from a
        // fresh detection; a real navigation clears through storage/session.
        if (msg.items.length === 0 && scanItems.length > 0) return false;
        lastScanVersion = `${msg.updatedAt || 0}:${msg.items.length}:${msg.items.map((i) => `${i.id || ""}@${i.url || ""}:${i.status || ""}`).join("|")}`;
        lastScanTab = tabId;
        scanItems = msg.items.filter(visibleItem);
        scanPending = msg.items.filter((i) => i && i.placeholder).length;
        scanPreparing = msg.items.filter((i) => i && visibleItem(i) && !visibleReady(i)).length;
        renderSummary();
        paintItemsSoon();
        setScanBusy(false);
      } else {
        loadScan().then(() => {
          renderSummary();
          paintItemsSoon();
          setScanBusy(false);
        });
      }
      return false;
    }
    case "JOB_UPDATED": {
      if (msg.job) {
        upsertJob(msg.job);
        paintJobsSoon();
      } else {
        scheduleJobsRefresh();
      }
      return false;
    }
    case "JOB_PROGRESS": {
      if (msg.job) upsertJob(msg.job);
      else if (msg.jobId) applyProgress(msg);
      paintJobsSoon();
      return false;
    }
    default:
      return false;
  }
}

function applyProgress(msg) {
  const job = jobs.find((entry) => entry.id === msg.jobId);
  if (!job) {
    scheduleJobsRefresh();
    return;
  }
  const progress = msg.progress && typeof msg.progress === "object" ? msg.progress : msg;
  job.progress = { ...(job.progress || {}), ...progress };
  if (msg.state) job.state = msg.state;
  for (const field of ["bytes", "segmentsDone", "segmentsTotal", "totalBytes", "speed", "eta", "recordedSec", "live", "stopReason"]) {
    if (msg[field] != null) job[field] = msg[field];
  }
  // The reason travels on the same message as the `failed`/`unsupported` state.
  // Dropping it left a red row with an empty reason line: the row said "a retry
  // resumes from the same point" while the stored job knew exactly why it had
  // stopped, and the only way to read that reason was to reload the panel.
  // `null` is copied too, so a retry can clear a stale reason.
  if (msg.error !== undefined) job.error = msg.error;
  if (msg.note !== undefined) job.note = msg.note;
  // A terminal state belongs to the store, not to this guess. Re-reading it
  // keeps the reason, the note and anything the service worker did right after
  // the failure (an expired-URL rescue, say) consistent with the row.
  if (msg.state && FINISHED.has(msg.state)) scheduleJobsRefresh();
}

function onStorageChanged(changes, area) {
  // `area` is the AREA NAME as a string ("session" / "local"), not the
  // `chrome.storage.session` object. Comparing it to that object was always
  // false, so this whole handler was dead code: the scan channel the service
  // worker writes to (`scan:<tabId>` in session storage) never reached the panel
  // live. Every detection the content script made while the panel was open was
  // invisible until a reload or a manual rescan — the "detection rate is broken"
  // symptom. The SW deliberately does NOT also broadcast on every write (that
  // double-rendered), so this one comparison is the whole live path.
  if (area === "session") {
    const key = `scan:${tabId}`;
    if (changes[key]) {
      const value = changes[key].newValue;
      scanItems = value && Array.isArray(value.items) ? value.items.filter(visibleItem) : [];
      scanPending = value && Array.isArray(value.items) ? value.items.filter((i) => i && i.placeholder).length : 0;
      scanPreparing = value && Array.isArray(value.items) ? value.items.filter((i) => i && visibleItem(i) && !visibleReady(i)).length : 0;
      renderSummary();
      paintItemsSoon();
      setScanBusy(false);
    }
    return;
  }
  if (area !== "local") return;
  if (changes.jobs && changes.jobs.newValue) {
    const value = changes.jobs.newValue;
    if (Array.isArray(value) || (value && typeof value === "object")) {
      jobsBootstrapped = true;
      setJobs(Array.isArray(value) ? value : Object.values(value));
      paintJobsSoon();
    }
  }
  if (changes.settings && changes.settings.newValue) applySettings(changes.settings.newValue);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  if (!contextAlive()) {
    noteContextLost();
    return;
  }
  bind();
  bindListEvents();
  watchTabs();
  paintSkeletons();

  try {
    tabId = await resolveTab();
  } catch (e) {
    tabId = -1;
  }

  await Promise.all([loadSettings(), loadScanOrRescan(), loadJobs(), loadUiPrefs()]);
  // Late-arriving detections (tab opened before the content script finished
  // booting, or a restored tab after a browser restart) must reach a panel
  // whose initial read happened during document load. A bounded follow-up scan
  // closes that race without polling forever.
  if (tabId >= 0 && scanItems.length === 0) {
    setTimeout(() => {
      if (tabId >= 0 && scanItems.length === 0 && !scanBusy) {
        void rescan().catch(() => {});
      }
    }, 900);
  }
  dropSkeletons();
  renderSummary();
  renderEngine();
  renderItems();
  renderJobs();
}

// A hook for the e2e harness and for manual poking; defined before anything can
// throw so a broken boot is still inspectable.
window.__vgPanel = {
  get tabId() {
    return tabId;
  },
  get windowId() {
    return windowId;
  },
  get tabPinned() {
    return tabPinned;
  },
  followActiveTab,
  get items() {
    return scanItems;
  },
  get jobs() {
    return jobs;
  },
  get settings() {
    return settings;
  },
  get diagnostics() {
    return {
      scanReqSeq,
      jobsReqSeq,
      jobsBootstrapped,
      scanVersion: lastScanVersion,
    };
  },
  openPreview: (url) => {
    const row = [...itemRows.values()].find((entry) => entry.item && entry.item.url === url);
    if (!row) return false;
    openPreviewFor(row);
    return true;
  },
  closePreview,
  peekStop,
  /** Read-only peek state for the evidence probes: which door played, and
   *  whether frames are actually moving. */
  peekDebug: () => ({
    row: peek.row ? peek.row.key : null,
    media: !!peek.media,
    playing: peek.playing,
    remote: peek.remote,
    urls: peek.urls.length,
  }),
  thumbDebug: () => ({
    prepared: revealedKeys.size,
    queued: prepQueue.length,
    cache: previewCache.size,
    painted: document.querySelectorAll("#items .item__thumb.has-thumb").length,
  }),
};

boot().catch((error) => {
  dropSkeletons();
  setScanLabel(STR.scanNothing);
  setText(el.engineStatus, (error && error.message) || String(error));
  // eslint-disable-next-line no-console
  console.error("[panel] boot failed", error);
});
