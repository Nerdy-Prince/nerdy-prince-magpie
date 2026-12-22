// ---------------------------------------------------------------------------
// Classification.
//
// Maps a URL and/or a Content-Type onto the media kinds the downloader
// understands, and decides whether a playlist declares DRM.
//
// Pure module — no chrome.*, no DOM.
// ---------------------------------------------------------------------------

import { resolveUrl } from "./bytes.mjs";

/** kind: 'direct' | 'hls' | 'dash' | 'unresolved' */
export const KIND = Object.freeze({
  DIRECT: "direct",
  HLS: "hls",
  DASH: "dash",
  UNRESOLVED: "unresolved",
});

// ---------------------------------------------------------------------------
// The one extension list
//
// Every extension this extension knows about lives here, once. The service
// worker's webRequest filter, the content script's detector and classify()
// below all derive from these three frozen arrays, so a URL one of them
// recognises can never be invisible to another.
//
// `flac` is included because the engine's own DIRECT_EXT_RE already saves a
// .flac as .flac; a URL the engine understands must not be filtered out before
// it reaches the engine.
// ---------------------------------------------------------------------------

export const HLS_EXTENSIONS = Object.freeze(["m3u8"]);
export const DASH_EXTENSIONS = Object.freeze(["mpd"]);
export const DIRECT_EXTENSIONS = Object.freeze([
  "mp4", "m4v", "webm", "mkv", "mov", "ts", "m4s", "ogv", "flv", "3gp",
  "mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac",
]);

/** Extensions whose container is audio by definition. */
export const AUDIO_EXTENSIONS = Object.freeze(["mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac"]);

/**
 * The pattern every derived regex must contain: the extensions, longest-first
 * so no extension is a prefix of another, then a query, a fragment or the end
 * of the string. Matching is always case-insensitive.
 */
export const MEDIA_EXT_PATTERN = `(?:${[...HLS_EXTENSIONS, ...DASH_EXTENSIONS, ...DIRECT_EXTENSIONS]
  .sort((a, b) => b.length - a.length)
  .join("|")})`;

/** Build `\.<pattern>(?:[?#]|$)` with the `i` flag for a caller that needs it. */
export function extensionRegex() {
  return new RegExp(`\\.${MEDIA_EXT_PATTERN}(?:[?#]|$)`, "i");
}

/** `\.(?:a|b|c)(?:[?#]|$)` — the group is load-bearing: without it the
 *  alternation swallows the boundary and the whole regex splits apart. */
function extRegex(list) {
  return new RegExp(`\\.(?:${list.join("|")})(?:[?#]|$)`, "i");
}

const HLS_EXT = extRegex(HLS_EXTENSIONS);
const DASH_EXT = extRegex(DASH_EXTENSIONS);
const DIRECT_EXT = extRegex(DIRECT_EXTENSIONS);

// Content-Type values from the brief, plus the common variants browsers emit.
// MP3/AAC/opus/wav arrive as audio/* far more often than they arrive with a
// recognisable path, so the audio side matters as much as the video side.
const HLS_MIME = /(application\/vnd\.apple\.mpegurl|application\/x-mpegurl|audio\/mpegurl|application\/mpegurl)/i;
const DASH_MIME = /(application\/dash\+xml)/i;
const DIRECT_MIME =
  /^(video|audio)\/(mp4|webm|mp2t|quicktime|x-matroska|x-msvideo|ogg|x-m4v|mpeg|x-flv|3gpp|mp3|x-wav|wav|aac|opus|oga|x-ogg|x-flac|flac)/i;

/** Strip the query/hash so extension tests are not confused by tokens. */
function pathOf(url) {
  try {
    const u = new URL(url);
    return u.pathname;
  } catch {
    return String(url).split(/[?#]/)[0];
  }
}

/** The lower-case extension of a URL's path, without the dot; "" when it has none. */
export function extOf(url) {
  const path = pathOf(String(url ?? ""));
  const m = /\.([A-Za-z0-9]{1,12})$/.exec(path);
  return m ? m[1].toLowerCase() : "";
}

/**
 * The kind of a single extension, or UNRESOLVED when we do not know it.
 *
 * This is the table the shared arrays amount to, exposed so a caller holding
 * only an extension does not have to rebuild a URL to ask the question.
 */
export function classifyExt(ext) {
  const e = String(ext || "").toLowerCase().replace(/^\./, "");
  if (HLS_EXTENSIONS.includes(e)) return KIND.HLS;
  if (DASH_EXTENSIONS.includes(e)) return KIND.DASH;
  if (DIRECT_EXTENSIONS.includes(e)) return KIND.DIRECT;
  return KIND.UNRESOLVED;
}

/** True when an extension names a container that carries no video track. */
export function isAudioOnlyExt(ext) {
  return AUDIO_EXTENSIONS.includes(String(ext || "").toLowerCase().replace(/^\./, ""));
}

/**
 * Classify by URL first, then by Content-Type. Returns an object with `kind`
 * and the reason, so failures can be explained rather than guessed at.
 *
 * A Content-Type that names a transport stream (`video/mp2t`) overrides a
 * misleading file extension: HLS CDNs routinely serve segment streams from
 * URLs whose path ends in `.mp4`. The bytes are MPEG-TS, and the downloader
 * must treat them as such (and convert them) instead of saving a `.mp4` that
 * is really a transport stream.
 */
export function classify({ url = "", contentType = "" } = {}) {
  const p = pathOf(url);
  const ext = extOf(url);
  const ct = String(contentType).split(";")[0].trim().toLowerCase();

  if (HLS_EXT.test(p)) return { kind: KIND.HLS, via: "url", ext, reason: "URL ends in .m3u8" };
  if (DASH_EXT.test(p)) return { kind: KIND.DASH, via: "url", ext, reason: "URL ends in .mpd" };

  if (HLS_MIME.test(ct)) return { kind: KIND.HLS, via: "mime", ext, reason: `Content-Type ${ct}` };
  if (DASH_MIME.test(ct)) return { kind: KIND.DASH, via: "mime", ext, reason: `Content-Type ${ct}` };

  // A transport stream announced by Content-Type is a TS file whatever its
  // path says.
  if (/^(video\/mp2t|video\/mpeg-ts|application\/mp2t)$/.test(ct)) {
    return { kind: KIND.DIRECT, via: "mime", ext: "ts", reason: `Content-Type ${ct}` };
  }

  if (DIRECT_EXT.test(p)) return { kind: KIND.DIRECT, via: "url", ext, reason: "media file extension" };
  if (DIRECT_MIME.test(ct)) return { kind: KIND.DIRECT, via: "mime", ext, reason: `Content-Type ${ct}` };

  if (!url && !ct) return { kind: KIND.UNRESOLVED, via: "none", ext, reason: "no url and no content-type" };
  return { kind: KIND.UNRESOLVED, via: "none", ext, reason: "unrecognized media type" };
}

/** True when a URL can never be handed to chrome.downloads as-is. */
export function isBlobUrl(url) {
  return /^blob:/i.test(String(url));
}

/** True when the scheme is one we may fetch. */
export function isFetchable(url) {
  return /^(https?):/i.test(String(url));
}

// ---------------------------------------------------------------------------
// DRM detection
// ---------------------------------------------------------------------------

/**
 * Inspect an already-parsed HLS playlist model for DRM markers.
 * Returns a list of human-readable reasons; empty means "no DRM found".
 */
export function hlsDrmReasons(playlist) {
  const reasons = [];
  for (const key of playlist.keys || []) {
    const method = String(key.method || "").toUpperCase();
    const keyformat = key.keyformat == null ? "identity" : String(key.keyformat).toLowerCase();
    if (method && method !== "NONE" && method !== "AES-128") {
      reasons.push(`HLS key METHOD=${method}`);
    }
    // The brief: a KEYFORMAT other than identity is DRM, even for AES-128.
    if (keyformat && keyformat !== "identity") {
      reasons.push(`HLS key KEYFORMAT=${key.keyformat}`);
    }
  }
  return [...new Set(reasons)];
}

/**
 * Inspect DASH MPD text for ContentProtection. SAMPLE-AES / MPEG-DASH
 * ContentProtection both mean "unsupported: DRM" rather than "try harder".
 */
export function dashDrmReasons(mpdText) {
  const text = String(mpdText || "");
  const reasons = [];
  if (/<ContentProtection[\s>]/i.test(text)) reasons.push("DASH MPD declares ContentProtection");
  if (/<ContentProtection\b[^>]*schemeIdUri=["']urn:uuid:[^"']*EDEF8BA9/i.test(text)) {
    reasons.push("DASH MPD declares Widevine ContentProtection");
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Variant selection
// ---------------------------------------------------------------------------

/**
 * Highest-quality variant, per the brief: highest BANDWIDTH, then RESOLUTION.
 * Never silently degrades — a tie on both falls back to playlist order.
 */
export function pickBestVariant(variants) {
  if (!variants || !variants.length) return null;
  let best = variants[0];
  for (const v of variants.slice(1)) {
    const bw = num(v.bandwidth);
    const bbw = num(best.bandwidth);
    if (bw !== bbw) {
      if (bw > bbw) best = v;
      continue;
    }
    const area = areaOf(v);
    const barea = areaOf(best);
    if (area > barea) best = v;
  }
  return best;
}

/**
 * The same variants, highest quality first (BANDWIDTH, then RESOLUTION area,
 * then playlist order). Used for display lists, where "first" must mean "best";
 * pickBestVariant() above answers the single-comparison question instead.
 */
export function sortByQuality(variants) {
  return [...(variants || [])].sort((a, b) => {
    const bw = num(b.bandwidth) - num(a.bandwidth);
    if (bw !== 0) return bw;
    return areaOf(b) - areaOf(a);
  });
}

function num(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
}

function areaOf(v) {
  const w = num(v.width) || numFromResolution(v.resolution, 0);
  const h = num(v.height) || numFromResolution(v.resolution, 1);
  return w * h;
}

function numFromResolution(res, idx) {
  if (!res) return 0;
  if (typeof res === "object") return num(idx === 0 ? res.width : res.height);
  const m = /(\d+)\s*[x*]\s*(\d+)/i.exec(String(res));
  return m ? num(m[idx + 1]) : 0;
}

export { areaOf as variantArea };
