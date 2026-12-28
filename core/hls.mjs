// ---------------------------------------------------------------------------
// HLS playlist parsing.
//
// Handles both master and media playlists and produces a flat model the
// downloader can execute directly:
//
//   master -> { type:'master', variants:[{uri,bandwidth,resolution,...}] }
//   media  -> { type:'media', isLive, segments:[{uri,duration,sequence,key,map}] }
//
// Notes on the details that matter for correctness:
//  * Attribute lists are comma-separated but quoted values may contain commas,
//    so the attribute parser is quote-aware (CODECS="a,b" is one attribute).
//  * A segment inherits the most recent EXT-X-KEY and EXT-X-MAP. A KEY with
//    METHOD=NONE clears it.
//  * EXT-X-MAP is expected before the first segment of an fMP4 playlist; it is
//    resolved against the playlist URI like any other segment.
//
// Pure module — no chrome.*, no DOM.
// ---------------------------------------------------------------------------

import { resolveUrl } from "./bytes.mjs";
import { KIND } from "./classify.mjs";

/** What a playlist (or a downloaded result) is known to carry. */
export const TRACK = Object.freeze({
  VIDEO: "video",
  AUDIO: "audio",
  UNKNOWN: "unknown",
});

/** Split a tag line into its tag name and raw attribute string. */
function splitTag(line) {
  const i = line.indexOf(":");
  if (i === -1) return { tag: line.trim(), attrs: "" };
  return { tag: line.slice(0, i).trim(), attrs: line.slice(i + 1) };
}

/**
 * Parse an HLS attribute list into a plain object.
 * Quote-aware: `CODECS="avc1,mp4a"` yields one key. Unquoted numeric values are
 * stored as strings; callers convert where needed.
 */
export function parseAttributes(str) {
  const out = {};
  if (!str) return out;
  let i = 0;
  const n = str.length;
  while (i < n) {
    // key
    while (i < n && (str[i] === " " || str[i] === ",")) i++;
    const keyStart = i;
    while (i < n && str[i] !== "=" && str[i] !== ",") i++;
    const key = str.slice(keyStart, i).trim();
    if (!key) {
      // consume stray comma
      if (i < n && str[i] === ",") i++;
      continue;
    }
    if (i >= n || str[i] !== "=") {
      out[key.toUpperCase()] ??= true;
      continue;
    }
    i++; // skip '='
    let value = "";
    if (str[i] === '"') {
      i++;
      const valStart = i;
      while (i < n && str[i] !== '"') i++;
      value = str.slice(valStart, i);
      i++; // closing quote
    } else {
      const valStart = i;
      while (i < n && str[i] !== ",") i++;
      value = str.slice(valStart, i).trim();
    }
    out[key.toUpperCase()] = value;
    // advance past the separating comma if present
    while (i < n && str[i] !== ",") i++;
    if (i < n && str[i] === ",") i++;
  }
  return out;
}

/** Parse "640x360" / "640X360" into {width,height} or null. */
export function parseResolution(value) {
  if (!value) return null;
  const m = /(\d+)\s*[xX*]\s*(\d+)/.exec(String(value));
  if (!m) return null;
  return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
}

/**
 * Parse a playlist body. `baseUrl` is the playlist's own URL, used to resolve
 * relative URIs. Returns a model plus `warnings` for anything ignored.
 */
export function parsePlaylist(text, baseUrl) {
  const body = String(text).replace(/^﻿/, "");
  const lines = body.split(/\r?\n/);
  const warnings = [];

  const variants = [];
  const segments = [];
  const keys = [];
  const mapThumbs = [];

  let isMaster = false;
  let pendingVariant = null; // STREAM-INF awaiting its URI line
  let pendingSegment = null; // EXTINF awaiting its URI line
  let currentKey = null;
  let currentMap = null;

  let mediaSequence = 0;
  let hasEndList = false;
  let playlistType = null;
  let targetDuration = 0;
  let version = 0;
  let segmentIndex = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("#")) {
      const { tag, attrs } = splitTag(line);

      switch (tag) {
        case "#EXTM3U":
          break;

        case "#EXT-X-STREAM-INF": {
          isMaster = true;
          const a = parseAttributes(attrs);
          const res = parseResolution(a.RESOLUTION);
          pendingVariant = {
            bandwidth: a.BANDWIDTH != null ? parseInt(a.BANDWIDTH, 10) : 0,
            averageBandwidth: a["AVERAGE-BANDWIDTH"] != null ? parseInt(a["AVERAGE-BANDWIDTH"], 10) : 0,
            resolution: a.RESOLUTION || "",
            width: res ? res.width : 0,
            height: res ? res.height : 0,
            codecs: a.CODECS || "",
            frameRate: a["FRAME-RATE"] || "",
            audioGroup: a.AUDIO || "",
          };
          break;
        }

        case "#EXT-X-MEDIA": {
          // Alternate renditions (audio/subtitles). Kept in full, not just the
          // URI: DEFAULT/AUTOSELECT/CHANNELS/LANGUAGE are what make "pick the
          // audio track a browser would pick" reproducible, and a demuxed
          // stream's audio only exists here.
          const a = parseAttributes(attrs);
          const type = String(a.TYPE || "").toUpperCase();
          mapThumbs.push({
            type,
            groupId: a["GROUP-ID"] || "",
            name: a.NAME || "",
            uri: a.URI ? resolveUrl(baseUrl, a.URI) : "",
            language: a.LANGUAGE || "",
            assocLanguage: a["ASSOC-LANGUAGE"] || "",
            isDefault: String(a.DEFAULT || "").toUpperCase() === "YES",
            autoselect: String(a.AUTOSELECT || "").toUpperCase() === "YES",
            forced: String(a.FORCED || "").toUpperCase() === "YES",
            channels: a.CHANNELS || "",
            characteristics: a.CHARACTERISTICS || "",
            // A subtitle/close-caption rendition without a URI is served in-band;
            // one with a URI is a separate WebVTT track we do not download.
            inBand: !a.URI,
            kind: type,
          });
          break;
        }

        case "#EXTINF": {
          const duration = parseFloat(attrs.split(",")[0]);
          pendingSegment = { duration: Number.isFinite(duration) ? duration : 0 };
          break;
        }

        case "#EXT-X-BYTERANGE": {
          // BYTERANGE is not used by our fixtures; flag rather than mis-download.
          if (pendingSegment) pendingSegment.byteRange = attrs.trim();
          warnings.push("EXT-X-BYTERANGE is not supported");
          break;
        }

        case "#EXT-X-TARGETDURATION":
          targetDuration = parseFloat(attrs) || 0;
          break;

        case "#EXT-X-MEDIA-SEQUENCE":
          mediaSequence = parseInt(attrs, 10) || 0;
          break;

        case "#EXT-X-VERSION":
          version = parseInt(attrs, 10) || 0;
          break;

        case "#EXT-X-PLAYLIST-TYPE":
          playlistType = attrs.trim().toUpperCase();
          break;

        case "#EXT-X-ENDLIST":
          hasEndList = true;
          break;

        case "#EXT-X-KEY": {
          const a = parseAttributes(attrs);
          const method = String(a.METHOD || "").toUpperCase();
          if (!method || method === "NONE") {
            currentKey = null;
          } else {
            currentKey = {
              method,
              uri: a.URI ? resolveUrl(baseUrl, a.URI) : "",
              iv: a.IV || "",
              keyformat: a.KEYFORMAT == null ? "identity" : a.KEYFORMAT,
              keyformatVersions: a["KEYFORMATVERSIONS"] || "",
            };
            keys.push(currentKey);
          }
          break;
        }

        case "#EXT-X-MAP": {
          const a = parseAttributes(attrs);
          currentMap = a.URI ? resolveUrl(baseUrl, a.URI) : null;
          break;
        }

        case "#EXT-X-DISCONTINUITY":
        case "#EXT-X-DISCONTINUITY-SEQUENCE":
        case "#EXT-X-INDEPENDENT-SEGMENTS":
        case "#EXT-X-I-FRAMES-ONLY":
        case "#EXT-X-GAP":
        case "#EXT-X-PROGRAM-DATE-TIME":
          break;

        default:
          // Unknown tags are ignored — the spec requires that.
          break;
      }
      continue;
    }

    // A non-comment line is a URI: either a variant rendition or a segment.
    const uri = resolveUrl(baseUrl, line);

    if (pendingVariant) {
      pendingVariant.uri = uri;
      variants.push(pendingVariant);
      pendingVariant = null;
      continue;
    }

    // Segment URI.
    const duration = pendingSegment ? pendingSegment.duration : 0;
    const byteRange = pendingSegment ? pendingSegment.byteRange : undefined;
    pendingSegment = null;
    segments.push({
      index: segmentIndex++,
      sequence: mediaSequence + segmentIndex - 1,
      uri,
      duration,
      byteRange,
      key: currentKey,
      map: currentMap,
    });
  }

  if (pendingVariant) warnings.push("dangling #EXT-X-STREAM-INF without a URI");
  if (pendingSegment) warnings.push("dangling #EXTINF without a URI");

  if (isMaster && variants.length) {
    return {
      type: "master",
      url: baseUrl,
      variants,
      renditions: mapThumbs,
      version,
      warnings,
      kind: KIND.HLS,
    };
  }

  // A media playlist without EXT-X-ENDLIST is live.
  const isLive = !hasEndList;
  return {
    type: "media",
    url: baseUrl,
    segments,
    keys: dedupeKeys(keys),
    isLive,
    playlistType,
    targetDuration,
    version,
    mediaSequence,
    duration: segments.reduce((a, s) => a + s.duration, 0),
    warnings,
    kind: KIND.HLS,
  };
}

function dedupeKeys(keys) {
  const seen = new Set();
  const out = [];
  for (const k of keys) {
    const sig = `${k.method}|${k.uri}|${k.keyformat}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(k);
  }
  return out;
}

/** Convenience: is this body a master playlist? */
export function isMasterPlaylist(text) {
  return /^#EXT-X-STREAM-INF:/m.test(String(text));
}

/**
 * Choose the audio rendition for a master playlist the way a browser would:
 * the DEFAULT=YES rendition of the variant's audio group first, then the first
 * autoselectable one, then simply the first one with a URI.
 *
 * Returns null when the variant has no separate audio track (its media playlist
 * already carries audio muxed in, which is the common case).
 */
export function defaultAudioRendition(master, variant) {
  if (!master || !master.renditions || !variant || !variant.audioGroup) return null;
  const audios = master.renditions.filter(
    (r) => String(r.type).toUpperCase() === "AUDIO" && r.groupId === variant.audioGroup && r.uri
  );
  if (!audios.length) return null;
  return (
    audios.find((r) => r.isDefault && r.autoselect) ||
    audios.find((r) => r.isDefault) ||
    audios.find((r) => r.autoselect) ||
    audios[0]
  );
}

/**
 * What a playlist actually carries: 'video' | 'audio' | 'unknown'.
 *
 * For a master this is derived from the renditions and the variant list — an
 * audio-only master (or one whose only renditions are TYPE=AUDIO) names a
 * separate audio track, which matters because such a download must be saved as
 * audio and played as audio rather than announced as a broken video.
 */
export function trackKind(playlist) {
  if (!playlist) return TRACK.UNKNOWN;
  if (playlist.type === "media") {
    // A media playlist on its own says nothing about what is inside it. The
    // downloader decides from the bytes (or the response's Content-Type), which
    // is the only honest answer; guessing here would mislabel audio files.
    return TRACK.UNKNOWN;
  }
  const variants = playlist.variants || [];
  const renditions = playlist.renditions || [];
  const anyVideoRendition = renditions.some((r) => String(r.type).toUpperCase() === "VIDEO");
  if (anyVideoRendition) return TRACK.VIDEO;

  const classified = variants.map((v) => classifyCodecs(v.codecs)).filter((c) => c.known);
  if (classified.length && classified.every((c) => c.audioOnly)) return TRACK.AUDIO;

  const audioOnlyRenditions =
    renditions.length > 0 && renditions.every((r) => String(r.type).toUpperCase() === "AUDIO");
  // No video renditions, every rendition is audio, and (when the playlist says
  // anything about codecs) every variant is audio-only.
  if (audioOnlyRenditions && (classified.length === 0 || classified.every((c) => c.audioOnly))) {
    return variants.some((v) => /\baudio\b/i.test(String(v.name || ""))) ? TRACK.AUDIO : TRACK.UNKNOWN;
  }
  return TRACK.VIDEO;
}

/**
 * Split a CODECS attribute (or any codec list) into video and audio parts.
 * Matching is by RFC 6381 prefixes rather than a regex over full strings, so a
 * codec string we have never seen still lands on the right side.
 */
export function classifyCodecs(codecs) {
  const list = String(codecs || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const video = list.filter(isVideoCodec);
  const audio = list.filter((c) => !isVideoCodec(c));
  return {
    known: list.length > 0,
    video,
    audio,
    audioOnly: list.length > 0 && video.length === 0,
    videoOnly: list.length > 0 && audio.length === 0,
  };
}

function isVideoCodec(codec) {
  return /^(avc[1-9]|hvc1|hev1|dvh[1-9]|vp0?[89]|vp9|av01|mp4v|h263|s263|theora|xvid|divx)/.test(codec);
}

/** A human label for what a variant carries, used by the panel's list. */
export function codecLabel(codecs) {
  const { video, audio } = classifyCodecs(codecs);
  return [...audio, ...video].map((c) => c.split(".")[0]).join("+");
}

/**
 * Does this URL name an audio-only HLS rendition / media playlist?
 *
 * Real split-audio masters give their soundtrack playlist a recognisable
 * path: X/Twitter uses `/pl/mp4a/128000/<hash>.m3u8`, others `/audio/...`,
 * `audio.m3u8`, `mp4a-128k.m3u8`. Treating such a playlist as an ordinary
 * video row is how a one-click ended up saving an audio-only `.mp4` ("no
 * picture, only sound") — the worker remuxed the audio rendition as if it
 * were the video. This is a URL hint (conservative: only whole path segments
 * or a filename stem that starts with the audio marker), used to rank and
 * suppress audio renditions, never to reject a playlist that is genuinely the
 * only thing on the page.
 */
export function isAudioRenditionUrl(url) {
  let pathname = "";
  try {
    pathname = new URL(String(url || "")).pathname;
  } catch {
    pathname = String(url || "").split(/[?#]/)[0];
  }
  const lower = pathname.toLowerCase();
  if (!/\.(m3u8|m3u)$/.test(lower)) return false;
  const segs = lower.split("/").filter(Boolean);
  for (const seg of segs) {
    if (seg === "audio" || seg === "aud" || seg === "mp4a" || seg === "aac" || seg === "opus" || seg === "mp3") {
      return true;
    }
    if (/^(audio|aud|mp4a|aac|opus|mp3)[-_]?\d+k?$/.test(seg)) return true;
  }
  const base = segs[segs.length - 1] || "";
  const stem = base.replace(/\.(m3u8|m3u)$/, "");
  if (
    /^(audio|aud|mp4a|aac|opus|mp3)(?:[-_.]?(?:\d+(?:k|kbps)?|track|only|rendition))?$/.test(stem)
  ) {
    return true;
  }
  return false;
}

/** True when every rendition group in a master is audio. */
export function isAudioOnlyMaster(playlist) {
  return trackKind(playlist) === TRACK.AUDIO;
}
