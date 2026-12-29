// ---------------------------------------------------------------------------
// Container sniffing and fragment naming.
//
// Pure helpers shared by the downloader (which must decide whether a finished
// file is an MP4, a bare fragmented segment, MPEG-TS or something else before
// verifying/converting) and the service worker (which must never turn an
// HLS/DASH media segment into its own downloadable "video" row).
//
// A bare fragmented-MP4 segment (`styp`/`moof`/`mdat`, no `moov`) is the exact
// shape that produced `VERIFY_FAILED: no moov box`: it is a piece of a video,
// not a video. Recognising it here keeps it out of the candidate list and
// turns an explicit download of one into a clear explanation instead of a
// structural verification mystery.
// ---------------------------------------------------------------------------

const TS_PACKET = 188;
const TS_SYNC = 0x47;

function startsWithTsSync(b) {
  if (!b || b.length < TS_PACKET * 3) return false;
  const limit = Math.min(b.length - TS_PACKET * 2, TS_PACKET);
  for (let off = 0; off < limit; off += 1) {
    if (b[off] === TS_SYNC && b[off + TS_PACKET] === TS_SYNC && b[off + TS_PACKET * 2] === TS_SYNC) return true;
  }
  return false;
}

function fourcc(b, off) {
  return String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]);
}

/**
 * Identify a media container from its opening bytes.
 *
 * @param {Uint8Array} bytes first few MB of the file (enough for MP4 headers)
 * @returns {{kind: "ts"|"mp4"|"fmp4"|"mp4-fragment"|"webm"|"mkv"|"flv"|"ogg"|"html"|"empty"|"unknown", hasMoov:boolean, hasMoof:boolean, hasMdat:boolean, types:string[]}}
 */
export function sniffContainer(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const empty = { kind: "empty", hasMoov: false, hasMoof: false, hasMdat: false, types: [] };
  if (!b.length) return empty;

  if (startsWithTsSync(b)) {
    return { kind: "ts", hasMoov: false, hasMoof: false, hasMdat: false, types: ["ts"] };
  }

  // EBML magic: WebM or Matroska. The DocType string sits in the first ~64 bytes.
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    let text = "";
    for (let i = 0; i < Math.min(b.length, 128); i += 1) text += String.fromCharCode(b[i]);
    const isWebm = /webm/i.test(text);
    return { kind: isWebm ? "webm" : "mkv", hasMoov: false, hasMoof: false, hasMdat: false, types: [isWebm ? "webm" : "mkv"] };
  }
  if (b.length >= 4 && b[0] === 0x46 && b[1] === 0x4c && b[2] === 0x56) {
    return { kind: "flv", hasMoov: false, hasMoof: false, hasMdat: false, types: ["flv"] };
  }
  if (b.length >= 4 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) {
    return { kind: "ogg", hasMoov: false, hasMoof: false, hasMdat: false, types: ["ogg"] };
  }

  // A server that answered with an HTML error page instead of media.
  let probe = "";
  for (let i = 0; i < Math.min(b.length, 64); i += 1) {
    const c = b[i];
    if (c === 0) break;
    probe += String.fromCharCode(c);
  }
  if (/^\s*(?:<!doctype\s+html|<html|<head|<body|<\?xml)/i.test(probe)) {
    return { kind: "html", hasMoov: false, hasMoof: false, hasMdat: false, types: ["html"] };
  }

  // ISO-BMFF: walk top-level box headers inside the window.
  const types = new Set();
  let off = 0;
  let boxes = 0;
  while (off + 8 <= b.length) {
    let size = ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
    const type = fourcc(b, off + 4);
    let header = 8;
    if (size === 1) {
      if (off + 16 > b.length) break;
      const hi = ((b[off + 8] << 24) | (b[off + 9] << 16) | (b[off + 10] << 8) | b[off + 11]) >>> 0;
      const lo = ((b[off + 12] << 24) | (b[off + 13] << 16) | (b[off + 14] << 8) | b[off + 15]) >>> 0;
      size = hi * 2 ** 32 + lo;
      header = 16;
    } else if (size === 0) {
      size = b.length - off;
    }
    if (size < header || !/^[A-Za-z0-9 _-]{4}$/.test(type)) break;
    types.add(type);
    boxes += 1;
    if (off + size > b.length) break; // payload continues past the sniff window
    off += size;
    if (boxes > 100000) break;
  }

  const typeList = [...types];
  const hasFtyp = types.has("ftyp") || types.has("styp");
  const hasMoov = types.has("moov");
  const hasMoof = types.has("moof");
  const hasMdat = types.has("mdat");
  const base = { hasMoov, hasMoof, hasMdat, types: typeList };
  if (hasMoof && hasMoov) return { kind: "fmp4", ...base };
  // A complete MP4 whose single mdat also holds moof boxes would be odd; treat
  // moof+moov as fragmented above. Bare moof without moov is a segment.
  if (hasMoof) return { kind: "mp4-fragment", ...base };
  if (hasMoov) return { kind: "mp4", ...base };
  if (hasFtyp || hasMdat || types.has("sidx") || types.has("free") || types.has("wide")) {
    return { kind: "mp4", ...base };
  }
  return { kind: "unknown", ...base };
}

/**
 * Does this URL name look like a media *segment* / init fragment rather than a
 * whole video? Deliberately conservative: only unambiguous names (`init.mp4`,
 * `seg_1.mp4`, `chunk-00001.mp4`, `0001.mp4`, `fragment-2.mp4`, ...). The
 * caller combines this with "a playlist exists in the same directory" before
 * suppressing anything, so an ordinary `movie.mp4` beside an m3u8 is kept.
 */
export function isFragmentFilename(url) {
  let base = "";
  try {
    base = new URL(String(url || "")).pathname.split("/").pop() || "";
  } catch {
    base = String(url || "").split(/[?#]/)[0].split("/").pop() || "";
  }
  if (!base) return false;
  const stem = base.replace(/\.[A-Za-z0-9]{1,6}$/, "");
  if (!stem) return false;
  if (/^(init|header|moov|seg|chunk|frag|fragment)(?:[-_]?\d+)?$/i.test(stem)) return true;
  if (/^\d{2,}$/.test(stem)) return true;
  if (/[-_.]\d{5,}$/.test(stem)) return true;
  return false;
}

/** True when a URL names something that is definitely a stream segment/init. */
export function isSegmentUrl(url) {
  return /\.(ts|m4s|cmfv|cmfa|cmft)(?:[?#]|$)/i.test(String(url || ""));
}

// X stores its master under /pl/ but its opaque init and media pieces under
// /vid/ and /aud/. A progressive MP4 has no start/end pair. Keep IDs as strings.
export function xAssetKey(raw) {
  if (!raw || !String(raw).includes('twimg.com')) return '';
  try {
    const url = new URL(raw);
    const match = url.origin === 'https://pbs.twimg.com'
      ? /^\/(amplify_video|ext_tw_video|tweet_video)_thumb\/(\d+)\//.exec(url.pathname)
      : url.origin === 'https://video.twimg.com' && /^\/(amplify_video|ext_tw_video|tweet_video)\/(\d+)\//.exec(url.pathname);
    return match ? `${match[1]}/${match[2]}` : '';
  } catch { return ''; }
}

export function xMediaKey(raw, master = false) {
  const key = xAssetKey(raw);
  if (!key) return '';
  const url = new URL(raw);
  if (url.origin !== 'https://video.twimg.com') return '';
  const path = url.pathname.slice(key.length + 2);
  if (master) return /^pl\/[^/]+\.m3u8$/i.test(path) ? key : '';
  return isSegmentUrl(path) || /^(?:vid|aud)\/(?:[\w.-]+\/)?\d+\/\d+\/(?:[^/]+\/)*[^/]+\.(?:mp4|m4a)$/i.test(path) ? key : '';
}
