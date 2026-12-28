// ---------------------------------------------------------------------------
// ISO-BMFF (MP4) reading and writing.
//
// Two jobs live here, and both exist because a modern stream often keeps its
// audio and video in separate files:
//
//  1. READING. `parseTracks()` walks `moov`/`trak` to say what a file actually
//     contains (video H.264? audio AAC? how many channels?), so the panel can
//     describe a stream honestly and warn before a download that would have no
//     sound. `extractSamples()` pulls the coded samples out of either a plain
//     MP4 (`stbl` tables) or a fragmented one (`moof`/`traf`/`trun`).
//
//  2. WRITING. `muxTracks()` takes the samples of a video track and an audio
//     track — typically from two separate downloads — and writes one plain MP4
//     with both. This is a REMUX: the coded bytes are copied verbatim, never
//     re-encoded, so there is no quality loss and no codec support needed in
//     the browser.
//
// The writer emits a non-fragmented MP4 because that is what every player,
// phone and TV accepts, and because its sample tables are deterministic and
// easy to test. Track timescales stay exactly as the source declared them, so
// no timestamp is ever rescaled (a rescale is where A/V drift comes from).
//
// Pure module — no chrome.*, no DOM. Runs unchanged in an offscreen document
// and in Node.
// ---------------------------------------------------------------------------

import { readFourcc, readU32 } from "./bytes.mjs";

/** Handler types, as they appear in `hdlr`. */
export const HANDLER = Object.freeze({ VIDEO: "vide", AUDIO: "soun" });

/**
 * Offset of `width` inside a `VisualSampleEntry` *body* — 6 reserved bytes plus
 * the data reference index, then 16 bytes of pre-defined/reserved fields.
 * `height` follows it. Kept in one place because the reader and the writer must
 * agree or a remux silently produces a 0x0 track.
 */
const VISUAL_DIMS = 24;

const CONTAINER_BOXES = new Set([
  "moov",
  "trak",
  "mdia",
  "minf",
  "stbl",
  "moof",
  "traf",
  "mvex",
  "edts",
  "dinf",
  "udta",
  "mfra",
]);

/**
 * Iterate the boxes directly inside `[start, end)`.
 * Sizes of 0 (to EOF) and 1 (64-bit largesize) are both handled, because real
 * single-file downloads use `size: 0` for the trailing `mdat`.
 */
export function* boxes(bytes, start = 0, end = bytes.length) {
  let off = start;
  while (off + 8 <= end) {
    let size = readU32(bytes, off);
    const type = readFourcc(bytes, off + 4);
    let header = 8;
    if (size === 1) {
      if (off + 16 > end) return;
      size = readU32(bytes, off + 8) * 2 ** 32 + readU32(bytes, off + 12);
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header || off + size > end) {
      // A truncated or corrupt box ends the walk rather than throwing: callers
      // treat "what we could read" as the answer, and verification reports the
      // truncation separately.
      return;
    }
    yield { type, start: off, size, header, bodyStart: off + header, bodyEnd: off + size };
    off += size;
  }
}

/** First direct child box of `type`, or null. */
export function findBox(bytes, parent, type) {
  const end = parent ? parent.bodyEnd : bytes.length;
  const start = parent ? parent.bodyStart : 0;
  for (const b of boxes(bytes, start, end)) {
    if (b.type === type) return b;
  }
  return null;
}

/** Every direct child box of `type`. */
export function findBoxes(bytes, parent, type) {
  const out = [];
  const end = parent ? parent.bodyEnd : bytes.length;
  const start = parent ? parent.bodyStart : 0;
  for (const b of boxes(bytes, start, end)) {
    if (b.type === type) out.push(b);
    else if (CONTAINER_BOXES.has(b.type)) {
      // Only one level of nesting is ever needed for `trak`-scoped lookups, so
      // this deliberately does not recurse.
    }
  }
  return out;
}

/** Depth-first search for the first box of `type` anywhere below `parent`. */
export function findDeep(bytes, parent, type) {
  const end = parent ? parent.bodyEnd : bytes.length;
  const start = parent ? parent.bodyStart : 0;
  for (const b of boxes(bytes, start, end)) {
    if (b.type === type) return b;
    if (CONTAINER_BOXES.has(b.type)) {
      const hit = findDeep(bytes, b, type);
      if (hit) return hit;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Reading: what does this file contain?
// ---------------------------------------------------------------------------

const VIDEO_CODEC_NAMES = {
  avc1: "H.264",
  avc3: "H.264",
  hvc1: "HEVC",
  hev1: "HEVC",
  dvh1: "Dolby Vision",
  dvhe: "Dolby Vision",
  vp08: "VP8",
  vp09: "VP9",
  av01: "AV1",
  mp4v: "MPEG-4",
};

const AUDIO_CODEC_NAMES = {
  mp4a: "AAC",
  ac3: "AC-3",
  ec3: "E-AC-3",
  "ac-3": "AC-3",
  "ec-3": "E-AC-3",
  opus: "Opus",
  alac: "ALAC",
  flac: "FLAC",
  "sowt": "PCM",
  "twos": "PCM",
  "lpcm": "PCM",
};

/**
 * Describe every track in an MP4 (fragmented or not).
 *
 * Returns `{ tracks: [{ id, type, codec, codecName, timescale, width, height,
 * channels, sampleRate, language, hdr }], video, audio, durationSec }`.
 * `video`/`audio` are the first track of each kind, or null.
 */
export function parseTracks(bytes) {
  const moov = findBox(bytes, null, "moov");
  if (!moov) return { tracks: [], video: null, audio: null, durationSec: 0 };

  const mvhd = findBox(bytes, moov, "mvhd");
  const movieTimescale = mvhd ? readMvhdTimescale(bytes, mvhd) : 0;
  const movieDuration = mvhd ? readMvhdDuration(bytes, mvhd) : 0;

  const tracks = [];
  for (const trak of findBoxes(bytes, moov, "trak")) {
    const info = readTrak(bytes, trak);
    if (info) tracks.push(info);
  }

  const video = tracks.find((t) => t.type === HANDLER.VIDEO) || null;
  const audio = tracks.find((t) => t.type === HANDLER.AUDIO) || null;
  const durationSec = movieTimescale ? movieDuration / movieTimescale : 0;
  return { tracks, video, audio, durationSec };
}

function readMvhdTimescale(b, mvhd) {
  const version = b[mvhd.bodyStart];
  // version(1) + flags(3) + created + modified
  const off = mvhd.bodyStart + 4 + (version === 1 ? 16 : 8);
  return readU32(b, off) || 0;
}

function readMvhdDuration(b, mvhd) {
  const version = b[mvhd.bodyStart];
  const off = mvhd.bodyStart + 4 + (version === 1 ? 16 : 8) + 4;
  if (version === 1) return readU32(b, off) * 2 ** 32 + readU32(b, off + 4);
  return readU32(b, off) || 0;
}

function versionOf(b, box) {
  return b[box.bodyStart];
}

/** `track_ID` of a `tkhd` box. */
function readTrackId(b, tkhd) {
  const timeSize = versionOf(b, tkhd) === 1 ? 8 : 4;
  return readU32(b, tkhd.bodyStart + 4 + timeSize * 2) || 0;
}

function readTrak(b, trak) {
  const tkhd = findBox(b, trak, "tkhd");
  const mdia = findBox(b, trak, "mdia");
  if (!mdia) return null;
  const mdhd = findBox(b, mdia, "mdhd");
  const hdlr = findBox(b, mdia, "hdlr");
  const minf = findBox(b, mdia, "minf");
  const stbl = minf ? findBox(b, minf, "stbl") : null;
  const stsd = stbl ? findBox(b, stbl, "stsd") : null;

  // hdlr: version+flags(4) pre_defined(4) handler_type(4)
  const type = hdlr && hdlr.bodyEnd - hdlr.bodyStart >= 12 ? readFourcc(b, hdlr.bodyStart + 8) : "";
  const entry = stsd ? readSampleEntry(b, stsd) : null;

  // tkhd, from body offset 0: version+flags(4), then creation/modification as
  // 4- or 8-byte values, then track_ID(4) reserved(4) duration, then
  // reserved(8) layer(2) alternate_group(2) volume(2) reserved(2) matrix(36)
  // width(4) height(4) = 84 bytes for v0, 96 for v1.
  let id = 0;
  let width = 0;
  let height = 0;
  if (tkhd) {
    const v1 = versionOf(b, tkhd) === 1;
    const timeSize = v1 ? 8 : 4;
    id = readTrackId(b, tkhd);
    const geometryAt = tkhd.bodyStart + 64 + timeSize * 3;
    width = readFixed16(b, geometryAt);
    height = readFixed16(b, geometryAt + 4);
  }

  return {
    id,
    type,
    timescale: mdhd ? readMdhdTimescale(b, mdhd) : 0,
    language: mdhd ? readMdhdLanguage(b, mdhd) : "",
    codec: entry ? entry.fourcc : "",
    codecName: codecName(entry ? entry.fourcc : "", type),
    width: entry && entry.width ? entry.width : width,
    height: entry && entry.height ? entry.height : height,
    channels: entry ? entry.channels : 0,
    sampleRate: entry ? entry.sampleRate : 0,
    hdr: entry ? entry.hdr : false,
  };
}

function readMdhdTimescale(b, mdhd) {
  const version = b[mdhd.bodyStart];
  const off = mdhd.bodyStart + 4 + (version === 1 ? 16 : 8);
  return readU32(b, off) || 0;
}

/** ISO-639-2/T packed into 15 bits, 5 bits per letter, offset by 0x60. */
function readMdhdLanguage(b, mdhd) {
  const version = b[mdhd.bodyStart];
  const off = mdhd.bodyStart + 4 + (version === 1 ? 16 : 8) + 4 + (version === 1 ? 8 : 4);
  const packed = (b[off] << 8) | b[off + 1];
  const letters = [(packed >> 10) & 0x1f, (packed >> 5) & 0x1f, packed & 0x1f]
    .map((n) => String.fromCharCode(n + 0x60))
    .join("");
  return /^[a-z]{3}$/.test(letters) ? letters : "";
}

function readFixed16(b, off) {
  const v = readU32(b, off);
  return v == null ? 0 : v / 65536;
}

/** Read the first sample entry of an `stsd` (codec fourcc, size, channels). */
function readSampleEntry(b, stsd) {
  // version(1)+flags(3)+entry_count(4)
  const first = stsd.bodyStart + 8;
  const size = readU32(b, first);
  const fourcc = readFourcc(b, first + 4);
  if (!size || size < 8 || first + size > b.length) return null;

  const box = { bodyStart: first + 8, bodyEnd: first + size };
  const kids = [...boxes(b, box.bodyStart, box.bodyEnd)];
  const parsed = parseSampleEntry(b, fourcc, box.bodyStart, box.bodyEnd, kids, 0);
  return { fourcc, start: first, end: first + size, ...parsed };
}

/**
 * Interpret one sample entry. `payload` is the offset just past the fourcc.
 *
 * The audio and video layouts are fixed by ISO/IEC 14496-12: an audio entry has
 * eight more reserved bytes than a video one, and both end in (sometimes
 * several) child boxes we read for the real details — channel count and sample
 * rate live in the codec-specific box (`dOps`/`dfLa`/`dac3`), not only in the
 * legacy 16-bit fields that a modern encoder leaves at zero.
 */
function parseSampleEntry(b, fourcc, payload, end, kids, depth) {
  const audioish = !(fourcc in VIDEO_CODEC_NAMES) && isAudioFourcc(fourcc);
  const out = { width: 0, height: 0, channels: 0, sampleRate: 0, hdr: false };

  if (audioish) {
    // AudioSampleEntry, from body offset 0: reserved[6] data_reference_index(2)
    //   version(2) revision(2) vendor(4) channelcount(2) samplesize(2)
    //   pre_defined(2) reserved(2) samplerate(4)   <- 16.16 fixed point
    // QuickTime "v1" inserts four 32-bit values (packet/frame sizes) before
    // channelcount, so every field moves by 16.
    const base = payload + 8;
    if (base + 20 <= end) {
      const version = (b[base] << 8) | b[base + 1];
      const fields = base + 8 + (version === 1 && base + 32 <= end ? 16 : 0);
      out.channels = ((b[fields] << 8) | b[fields + 1]) >>> 0;
      const rate = readU32(b, fields + 8);
      out.sampleRate = rate >>> 16;
      if (!out.sampleRate) out.sampleRate = rate >>> 0;
    }
    for (const k of kids) readAudioChild(b, k, out);
  } else {
    // VisualSampleEntry: pre_defined(2) reserved(2) pre_defined(12)
    //                      width(2) height(2) hres(4) vres(4) reserved(4)
    //                      frame_count(2) compressorname(32) depth(2)
    //                      pre_defined(2)
    // `payload` is the box body, so the 16 bytes above land on 16 and the
    // dimensions start at 24.
    out.width = ((b[payload + VISUAL_DIMS] << 8) | b[payload + VISUAL_DIMS + 1]) >>> 0;
    out.height = ((b[payload + VISUAL_DIMS + 2] << 8) | b[payload + VISUAL_DIMS + 3]) >>> 0;
    const colr = kids.find((k) => k.type === "colr");
    if (colr) {
      const primaries = ((b[colr.bodyStart + 4] << 8) | b[colr.bodyStart + 5]) >>> 0;
      const transfer = ((b[colr.bodyStart + 6] << 8) | b[colr.bodyStart + 7]) >>> 0;
      // 16 = PQ (HDR10), 18 = HLG; 9 = BT.2020 primaries.
      out.hdr = transfer === 16 || transfer === 18 || primaries === 9;
    }
  }
  return out;
}

function isAudioFourcc(fourcc) {
  const k = String(fourcc || "").toLowerCase();
  return (
    AUDIO_CODEC_NAMES[fourcc] != null ||
    AUDIO_CODEC_NAMES[k] != null ||
    /^(mp4a|ac-3|ec-3|ac-4|opus|alac|flac|sowt|twos|lpcm|samr|sawb|ulaw|alaw|dtsc|dtse|dtsh|dtsl|dtsx|mha1|mhm1)$/.test(
      k
    )
  );
}

/** Channel/sample-rate details from the codec-specific child boxes. */
function readAudioChild(b, box, out) {
  const four = box.type;
  if (four === "dOps" && box.bodyEnd - box.bodyStart >= 11) {
    // OpusSpecificBox: version(1) channels(1) pre_skip(2) input_rate(4)
    out.channels = out.channels || b[box.bodyStart + 1];
    const rate = readU32(b, box.bodyStart + 4);
    out.sampleRate = out.sampleRate || rate;
  } else if (four === "dfLa" && box.bodyEnd - box.bodyStart >= 8) {
    // FLAC: fullbox(4) then metadata blocks; STREAMINFO holds the rate.
    out.sampleRate = out.sampleRate || readU32(b, box.bodyStart + 4) / 65536;
  } else if ((four === "dac3" || four === "dec3") && box.bodyEnd - box.bodyStart >= 4) {
    const v = readU32(b, box.bodyStart);
    if (four === "dac3") {
      // acmod(3) bsid(5) ... lfeon is bit 6 of the second byte group
      const acmod = v >>> 29;
      const lfeon = (v >>> 25) & 1;
      out.channels = out.channels || channelsForAcmod(acmod, lfeon);
    }
  } else if (four === "wave" || four === "enda") {
    for (const k of boxes(b, box.bodyStart, box.bodyEnd)) readAudioChild(b, k, out);
  }
}

function channelsForAcmod(acmod, lfeon) {
  const table = { 0: 2, 1: 1, 2: 2, 3: 3, 4: 3, 5: 4, 6: 4, 7: 5 };
  return (table[acmod] || 0) + (lfeon ? 1 : 0);
}

/** Human name for a sample-entry fourcc. */
export function codecName(fourcc, type) {
  if (VIDEO_CODEC_NAMES[fourcc]) return VIDEO_CODEC_NAMES[fourcc];
  if (AUDIO_CODEC_NAMES[fourcc]) return AUDIO_CODEC_NAMES[fourcc];
  const lower = String(fourcc || "").toLowerCase();
  const lowerHit = Object.keys(AUDIO_CODEC_NAMES).find((k) => k.toLowerCase() === lower);
  if (lowerHit) return AUDIO_CODEC_NAMES[lowerHit];
  const videoHit = Object.keys(VIDEO_CODEC_NAMES).find((k) => k.toLowerCase() === lower);
  if (videoHit) return VIDEO_CODEC_NAMES[videoHit];
  if (type === HANDLER.VIDEO) return fourcc || "video";
  if (type === HANDLER.AUDIO) return fourcc || "audio";
  return fourcc || "unknown";
}

// ---------------------------------------------------------------------------
// Plain-MP4 rewrite (fragmented MP4 -> standard MP4)
// ---------------------------------------------------------------------------

/** True when the file has a top-level `moof` fragment (fragmented MP4). */
export function isFragmentedMp4(bytes) {
  for (const b of boxes(bytes, 0, bytes.length)) {
    if (b.type === "moof") return true;
  }
  return false;
}

/**
 * Rewrite a fragmented MP4 into a plain, non-fragmented MP4.
 *
 * Fragmented MP4s (HLS/DASH segments and MediaRecorder's MP4 output) keep
 * their `moov` tables incomplete: a browser may seek poorly or a desktop
 * player may refuse the file. The coded samples are copied verbatim into one
 * standard file — no re-encode, no quality change.
 *
 * Returns a Uint8Array. Throws when no usable track/samples are present.
 */
export function remuxMp4ToPlain(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const info = parseTracks(bytes);
  if (!info.tracks.length) throw new Error("remuxMp4ToPlain: no MP4 tracks found");
  const tracks = [];
  for (const t of info.tracks) {
    const extracted = extractSamples(bytes, t.id);
    if (extracted && extracted.samples && extracted.samples.length && extracted.entry) {
      tracks.push(extracted);
    }
  }
  if (!tracks.length) throw new Error("remuxMp4ToPlain: no extractable samples");
  // Never silently drop a declared track: losing the video samples while
  // keeping audio turns a picture-with-sound download into an audio-only file
  // that looks like a broken video ("picture does not come, only sound").
  const kindOf = (t) => (t && (t.track || t).type);
  const hasVideoTrack = tracks.some((t) => kindOf(t) === HANDLER.VIDEO);
  const hasAudioTrack = tracks.some((t) => kindOf(t) === HANDLER.AUDIO);
  if (info.video && !hasVideoTrack) throw new Error("remuxMp4ToPlain: video track produced no samples");
  if (info.audio && !hasAudioTrack) throw new Error("remuxMp4ToPlain: audio track produced no samples");
  return muxTracks(tracks);
}

// ---------------------------------------------------------------------------
// Reading: sample extraction
// ---------------------------------------------------------------------------

/**
 * Pull the coded samples of one track out of a plain or fragmented MP4.
 *
 * Returns `{ samples: [{ data, duration, flags, cts }], timescale, durationSec,
 * entry (raw `stsd` bytes), track }` or null when the track is absent.
 *
 * `flags` is the MP4 sample_flags field (sync samples have bit 0x10000 clear);
 * `cts` is the composition-time offset in track timescale units.
 */
export function extractSamples(bytes, trackId, opts = {}) {
  const moov = findBox(bytes, null, "moov");
  if (!moov) return null;

  const wanted = Number(trackId) || 0;
  let trak = null;
  for (const t of findBoxes(bytes, moov, "trak")) {
    const tkhd = findBox(bytes, t, "tkhd");
    if (!tkhd) continue;
    if (!wanted || readTrackId(bytes, tkhd) === wanted) {
      trak = t;
      break;
    }
  }
  if (!trak) return null;

  const mdia = findBox(bytes, trak, "mdia");
  const mdhd = mdia ? findBox(bytes, mdia, "mdhd") : null;
  const minf = mdia ? findBox(bytes, mdia, "minf") : null;
  const stbl = minf ? findBox(bytes, minf, "stbl") : null;
  const stsd = stbl ? findBox(bytes, stbl, "stsd") : null;
  const timescale = mdhd ? readMdhdTimescale(bytes, mdhd) : 0;
  const track = readTrak(bytes, trak);

  // The raw sample-entry box (`stsd`'s child) is copied verbatim into the
  // output so codec configuration (avcC/hvcC/esds) survives the remux.
  const entryInfo = stsd ? readSampleEntry(bytes, stsd) : null;
  const entry = entryInfo ? bytes.slice(entryInfo.start, entryInfo.end) : null;

  const fragmented = samplesFromFragments(bytes, trackId || (track && track.id), opts);
  if (fragmented && fragmented.samples.length) {
    return { ...fragmented, timescale, entry, track, durationSec: sumDuration(fragmented.samples) / (timescale || 1) };
  }

  const plain = stbl ? samplesFromTables(bytes, stbl) : null;
  if (!plain || !plain.length) return null;
  return {
    samples: plain,
    timescale,
    entry,
    track,
    durationSec: sumDuration(plain) / (timescale || 1),
  };
}

function sumDuration(samples) {
  let total = 0;
  for (const s of samples) total += s.duration || 0;
  return total;
}

/**
 * Walk every `moof` in the file and collect the `traf` that belongs to
 * `trackId`. Fragment defaults come from `tfhd` (and `trex` in the init).
 */
function samplesFromFragments(bytes, trackId, opts = {}) {
  const wanted = Number(trackId) || 0;
  if (!wanted) return null;

  const moov = findBox(bytes, null, "moov");
  const trexDefaults = moov ? readTrex(bytes, moov, wanted) : { duration: 0, size: 0, flags: 0 };

  const samples = [];
  let found = false;
  for (const moof of boxes(bytes, 0, bytes.length)) {
    if (moof.type !== "moof") continue;
    for (const traf of findBoxes(bytes, moof, "traf")) {
      const tfhd = findBox(bytes, traf, "tfhd");
      if (!tfhd) continue;
      const id = readU32(bytes, tfhd.bodyStart + 4);
      if (id !== wanted) continue;
      found = true;

      const tfFlags = readU32(bytes, tfhd.bodyStart) & 0xffffff;
      let off = tfhd.bodyStart + 8;
      let baseDataOffset = 0;
      let defaultDuration = trexDefaults.duration;
      let defaultSize = trexDefaults.size;
      let defaultFlags = trexDefaults.flags;
      if (tfFlags & 0x000001) {
        baseDataOffset = readU32(bytes, off) * 2 ** 32 + readU32(bytes, off + 4);
        off += 8;
      }
      if (tfFlags & 0x000002) off += 4; // sample_description_index
      if (tfFlags & 0x000008) {
        defaultDuration = readU32(bytes, off);
        off += 4;
      }
      if (tfFlags & 0x000010) {
        defaultSize = readU32(bytes, off);
        off += 4;
      }
      if (tfFlags & 0x000020) {
        defaultFlags = readU32(bytes, off);
        off += 4;
      }

      // The default-base-is-moof flag (0x020000) is the common case: data
      // offsets in trun are relative to the start of the enclosing moof.
      let cursor = tfFlags & 0x020000 ? moof.start : baseDataOffset;

      for (const trun of findBoxes(bytes, traf, "trun")) {
        const tf = readU32(bytes, trun.bodyStart) & 0xffffff;
        const count = readU32(bytes, trun.bodyStart + 4);
        let p = trun.bodyStart + 8;
        let dataOffset = 0;
        if (tf & 0x000001) {
          dataOffset = readU32(bytes, p) | 0; // signed
          p += 4;
        }
        if (tf & 0x000004) p += 4; // first_sample_flags

        let runCursor = cursor + dataOffset;
        for (let i = 0; i < count; i++) {
          let duration = defaultDuration;
          let size = defaultSize;
          let sampleFlags = defaultFlags;
          let cts = 0;
          if (tf & 0x000100) {
            duration = readU32(bytes, p);
            p += 4;
          }
          if (tf & 0x000200) {
            size = readU32(bytes, p);
            p += 4;
          }
          if (tf & 0x000400) {
            sampleFlags = readU32(bytes, p);
            p += 4;
          } else if (tf & 0x000004 && i === 0) {
            sampleFlags = readU32(bytes, trun.bodyStart + 12);
          }
          if (tf & 0x000800) {
            cts = readU32(bytes, p) | 0;
            p += 4;
          }
          if (runCursor + size <= bytes.length) {
            samples.push({
              data: bytes.subarray(runCursor, runCursor + size),
              duration,
              flags: sampleFlags,
              cts,
            });
          }
          runCursor += size;
        }
        cursor = runCursor;
      }
    }
  }

  if (!found) return null;
  return { samples: normalizeCts(samples) };
}

function readTrex(bytes, moov, trackId) {
  const mvex = findBox(bytes, moov, "mvex");
  if (!mvex) return { duration: 0, size: 0, flags: 0 };
  for (const trex of findBoxes(bytes, mvex, "trex")) {
    if (readU32(bytes, trex.bodyStart + 4) !== trackId) continue;
    return {
      duration: readU32(bytes, trex.bodyStart + 12) || 0,
      size: readU32(bytes, trex.bodyStart + 16) || 0,
      flags: readU32(bytes, trex.bodyStart + 20) || 0,
    };
  }
  return { duration: 0, size: 0, flags: 0 };
}

/**
 * Shift composition offsets so the earliest presentation time is zero.
 *
 * Encoders routinely write negative composition offsets (a B-frame reordered
 * before its anchor), which an MP4 `ctts` cannot express in its version-0
 * unsigned form. Shifting the whole track by a constant keeps every relative
 * offset intact — the picture order does not change — and lets the writer use
 * the simple unsigned table.
 */
function normalizeCts(samples) {
  if (!samples.length) return samples;
  let min = 0;
  let dts = 0;
  for (const s of samples) {
    if (dts + s.cts < min) min = dts + s.cts;
    dts += s.duration;
  }
  if (min >= 0) return samples;
  for (const s of samples) s.cts -= min;
  return samples;
}

/** Samples from a plain MP4: stts/stsc/stsz/stco/co64/ctts/stss. */
function samplesFromTables(bytes, stbl) {
  const stsz = findBox(bytes, stbl, "stsz");
  if (!stsz) return null;
  const sampleSize = readU32(bytes, stsz.bodyStart + 4);
  const count = readU32(bytes, stsz.bodyStart + 8);
  if (!count) return null;

  const sizes = new Array(count);
  if (sampleSize) {
    sizes.fill(sampleSize);
  } else {
    for (let i = 0; i < count; i++) sizes[i] = readU32(bytes, stsz.bodyStart + 12 + i * 4);
  }

  const durations = expandStts(bytes, findBox(bytes, stbl, "stts"), count);
  const ctsOffsets = expandCtts(bytes, findBox(bytes, stbl, "ctts"), count);
  const syncFlags = expandStss(bytes, findBox(bytes, stbl, "stss"), count);
  const chunkOffsets = readChunkOffsets(bytes, findBox(bytes, stbl, "stco"), findBox(bytes, stbl, "co64"));
  const chunkRun = expandStsc(bytes, findBox(bytes, stbl, "stsc"));
  if (!chunkOffsets.length) return null;

  const samples = [];
  let index = 0;
  for (let chunk = 0; chunk < chunkOffsets.length && index < count; chunk++) {
    const perChunk = samplesPerChunk(chunkRun, chunk + 1);
    let off = chunkOffsets[chunk];
    for (let i = 0; i < perChunk && index < count; i++) {
      const size = sizes[index] || 0;
      const within = off + size <= bytes.length;
      samples.push({
        // Copy: the writer may lay the data out differently, and a subarray of
        // a buffer that is garbage-collected later is not worth the risk.
        data: within ? bytes.slice(off, off + size) : new Uint8Array(0),
        duration: durations[index] || 0,
        flags: syncFlags[index] ? 0 : 0x10000,
        cts: ctsOffsets[index] || 0,
      });
      off += size;
      index++;
    }
  }
  if (samples.length !== count) {
    // The tables disagree with the sample count: the file is not trustworthy
    // enough to remux, and a partial track would produce silent A/V drift.
    return null;
  }
  return normalizeCts(samples);
}

function expandStts(bytes, stts, count) {
  const out = new Array(count).fill(0);
  if (!stts) return out;
  const entries = readU32(bytes, stts.bodyStart + 4);
  let p = stts.bodyStart + 8;
  let i = 0;
  for (let e = 0; e < entries && i < count; e++) {
    const runLength = readU32(bytes, p);
    const delta = readU32(bytes, p + 4);
    p += 8;
    for (let k = 0; k < runLength && i < count; k++) out[i++] = delta;
  }
  return out;
}

function expandCtts(bytes, ctts, count) {
  const out = new Array(count).fill(0);
  if (!ctts) return out;
  const entries = readU32(bytes, ctts.bodyStart + 4);
  let p = ctts.bodyStart + 8;
  let i = 0;
  for (let e = 0; e < entries && i < count; e++) {
    const runLength = readU32(bytes, p);
    const offset = readU32(bytes, p + 4) | 0;
    p += 8;
    for (let k = 0; k < runLength && i < count; k++) out[i++] = offset;
  }
  return out;
}

/** stss lists the sync samples; without it every sample is a sync sample. */
function expandStss(bytes, stss, count) {
  if (!stss) return new Array(count).fill(true);
  const out = new Array(count).fill(false);
  const entries = readU32(bytes, stss.bodyStart + 4);
  for (let e = 0; e < entries; e++) {
    const n = readU32(bytes, stss.bodyStart + 8 + e * 4);
    if (n >= 1 && n <= count) out[n - 1] = true;
  }
  return out;
}

function readChunkOffsets(bytes, stco, co64) {
  const out = [];
  const box = stco || co64;
  if (!box) return out;
  const entries = readU32(bytes, box.bodyStart + 4);
  const wide = box.type === "co64";
  for (let i = 0; i < entries; i++) {
    const off = box.bodyStart + 8 + i * (wide ? 8 : 4);
    out.push(wide ? readU32(bytes, off) * 2 ** 32 + readU32(bytes, off + 4) : readU32(bytes, off));
  }
  return out;
}

function expandStsc(bytes, stsc) {
  const runs = [];
  if (!stsc) return runs;
  const entries = readU32(bytes, stsc.bodyStart + 4);
  for (let i = 0; i < entries; i++) {
    const p = stsc.bodyStart + 8 + i * 12;
    runs.push({ firstChunk: readU32(bytes, p), perChunk: readU32(bytes, p + 4) });
  }
  return runs;
}

function samplesPerChunk(runs, chunkNumber) {
  let per = runs.length ? runs[0].perChunk : 0;
  for (const run of runs) {
    if (run.firstChunk <= chunkNumber) per = run.perChunk;
    else break;
  }
  return per;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Write one MP4 containing the given tracks.
 *
 * `tracks` is `[{ type, timescale, entry, samples, language }]` where `entry`
 * is the raw sample-entry box (`stsd`'s child) copied from the source. Coded
 * sample bytes are copied verbatim.
 *
 * Returns a Uint8Array.
 */
export function muxTracks(tracks) {
  const clean = tracks
    .filter((t) => t && t.samples && t.samples.length && t.entry && t.timescale)
    .map((t) => {
      // extractSamples() reports the track's own metadata under `track` while
      // the sample table it produced sits at the top level; accept either shape
      // so a handler type is never silently guessed.
      const info = t.track || t;
      const dataOf = (s) => (s instanceof Uint8Array ? s : new Uint8Array(s));
      let entry = dataOf(t.entry);
      let type = info.type === HANDLER.AUDIO ? HANDLER.AUDIO : HANDLER.VIDEO;
      // A `soun` track whose sample entry is an audio entry (even when the
      // codec fourcc is uppercase, as MediaRecorder writes `Opus`) must be
      // written with the audio handler and canonical entry.
      if (info.type === HANDLER.AUDIO || isAudioEntry(entry)) {
        type = HANDLER.AUDIO;
        entry = normalizeAudioEntry(entry);
      }
      return {
        type,
        timescale: t.timescale,
        entry,
        samples: t.samples.map((s) => ({
          data: dataOf(s.data),
          duration: s.duration,
          flags: s.flags || 0,
          cts: s.cts || 0,
        })),
        language: info.language || "und",
      };
    });
  if (!clean.length) throw new Error("muxTracks: no tracks with samples");

  const movieTimescale = 1000;
  const durations = clean.map((t) => sumDuration(t.samples) / t.timescale);
  const movieDurationSec = Math.max(...durations);
  const movieDuration = Math.round(movieDurationSec * movieTimescale);

  // Layout: ftyp, moov, then one mdat holding every sample back to back, in
  // track order. Chunk offsets therefore have to account for the mdat header
  // AND for everything already placed before this track's first sample.
  const ftyp = buildFtyp();
  const chunks = clean.map((t) => t.samples.map((s) => (s.data instanceof Uint8Array ? s.data : new Uint8Array(s.data))));
  const mdatPayload = chunks.reduce((a, list) => a + list.reduce((x, d) => x + d.byteLength, 0), 0);
  // Header only: building the whole box would allocate a second copy of every
  // sample just to learn its length.
  const mdatHeader = buildMdatHeader(mdatPayload);

  const preMoovLength = ftyp.byteLength;
  // The moov size depends on the chunk offsets, which depend on the moov size.
  // Compute once with placeholder offsets, then again with the real ones; the
  // second pass is exact because every offset field is a fixed width.
  let moov = buildMoov(clean, movieTimescale, movieDuration, 0);
  moov = buildMoov(clean, movieTimescale, movieDuration, preMoovLength + moov.byteLength + mdatHeader.byteLength);

  const dataStart = ftyp.byteLength + moov.byteLength + mdatHeader.byteLength;
  const out = new Uint8Array(dataStart + mdatPayload);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  out.set(mdatHeader, ftyp.byteLength + moov.byteLength);
  let off = dataStart;
  for (const list of chunks) {
    for (const d of list) {
      out.set(d, off);
      off += d.byteLength;
    }
  }
  return out;
}

/** An `mdat` header sized for `payload` bytes (64-bit largesize past 4 GiB). */
function buildMdatHeader(payload) {
  if (payload + 8 <= 0xffffffff) {
    const head = new Uint8Array(8);
    new DataView(head.buffer).setUint32(0, payload + 8);
    head.set([0x6d, 0x64, 0x61, 0x74], 4); // 'mdat'
    return head;
  }
  const head = new Uint8Array(16);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, 1);
  head.set([0x6d, 0x64, 0x61, 0x74], 4);
  dv.setUint32(8, Math.floor((payload + 16) / 2 ** 32));
  dv.setUint32(12, (payload + 16) >>> 0);
  return head;
}

/** True when a sample-entry box is an ISO AudioSampleEntry (reserved at 8, data_ref at 14). */
function isAudioEntry(entry) {
  if (!entry || entry.length < 16) return false;
  // An AudioSampleEntry begins with 6 reserved bytes (0) then data_reference_index (1).
  for (let i = 0; i < 6; i += 1) if (entry[i] !== 0) return false;
  return entry[6] === 0 && entry[7] === 1;
}

/**
 * Normalise a raw audio sample-entry box for `buildStbl`:
 *   * if its fourcc is an uppercase audio codec (e.g. `Opus` from
 *     MediaRecorder), rewrite it to the canonical lowercase `opus` (`dOps`);
 *   * if a `wave` wrapper is absent and the entry carries a `dOps` box, keep
 *     it as-is (readers accept the flat layout).
 */
function normalizeAudioEntry(entry) {
  if (!entry || entry.length < 8) return entry;
  const four = String.fromCharCode(entry[4], entry[5], entry[6], entry[7]);
  if (four === "Opus") {
    const out = new Uint8Array(entry);
    out.set([0x6f, 0x70, 0x75, 0x73], 4); // 'opus'
    return out;
  }
  return entry;
}

function buildMoov(tracks, movieTimescale, movieDuration, dataStart) {
  const traks = [];
  let sampleCursor = dataStart;
  const trackDefs = [];

  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    const total = sumDuration(t.samples);
    const sizes = t.samples.map((s) => s.data.byteLength);
    // One chunk per sample: the simplest mapping that is still legal, and it
    // makes the offset table exact no matter how the samples are sized.
    const offsets = [];
    let cursor = sampleCursor;
    for (const size of sizes) {
      offsets.push(cursor);
      cursor += size;
    }
    sampleCursor = cursor;
    trackDefs.push({ track: t, total, sizes, offsets, id: i + 1 });
  }

  for (const def of trackDefs) {
    const { track, total, sizes, offsets, id } = def;
    const body = concat([
      buildTkhd(id, Math.round((total / track.timescale) * movieTimescale), track),
      buildMdia(track, total, sizes, offsets),
    ]);
    traks.push(buildBox("trak", body));
  }

  const header = new Uint8Array(100);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, 0); // version + flags
  dv.setUint32(4, 0); // creation
  dv.setUint32(8, 0); // modification
  dv.setUint32(12, movieTimescale);
  dv.setUint32(16, movieDuration);
  dv.setUint32(20, 0x00010000); // rate 1.0
  dv.setUint16(24, 0x0100); // volume 1.0
  dv.setUint16(26, 0); // reserved
  dv.setUint32(28, 0); // reserved
  dv.setUint32(32, 0); // reserved
  // unity matrix
  const matrix = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
  matrix.forEach((v, i2) => dv.setUint32(36 + i2 * 4, v));
  // pre_defined[6]
  dv.setUint32(72, 0);
  dv.setUint32(76, 0);
  dv.setUint32(80, 0);
  dv.setUint32(84, 0);
  dv.setUint32(88, 0);
  dv.setUint32(92, 0);
  dv.setUint32(96, trackDefs.length + 1); // next_track_ID

  const mvhd = buildBox("mvhd", header);
  return buildBox("moov", concat([mvhd, ...traks]));
}

/**
 * Track header. Flags are always 7 (enabled | in movie | in preview): a track
 * that is not enabled is silently ignored by some players, which would look
 * exactly like the missing-sound bug this whole module exists to fix.
 */
function buildTkhd(trackId, duration, track) {
  const b = new Uint8Array(84);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 0x00000007); // version 0 + flags
  dv.setUint32(4, 0); // creation_time
  dv.setUint32(8, 0); // modification_time
  dv.setUint32(12, trackId);
  dv.setUint32(16, 0); // reserved
  dv.setUint32(20, duration);
  dv.setUint32(24, 0); // reserved
  dv.setUint32(28, 0); // reserved
  dv.setUint16(32, 0); // layer
  dv.setUint16(34, 0); // alternate_group
  dv.setUint16(36, track.type === HANDLER.AUDIO ? 0x0100 : 0); // volume
  dv.setUint16(38, 0); // reserved
  const matrix = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
  matrix.forEach((v, i) => dv.setUint32(40 + i * 4, v));
  const width = track.type === HANDLER.VIDEO ? readEntryWidth(track.entry) : 0;
  const height = track.type === HANDLER.VIDEO ? readEntryHeight(track.entry) : 0;
  dv.setUint32(76, Math.round(width * 65536));
  dv.setUint32(80, Math.round(height * 65536));
  return buildBox("tkhd", b);
}

/**
 * Width/height of a raw sample-entry box (header included, as returned by
 * `extractSamples`). Used by the writer, which must not re-parse the entry.
 */
function readEntryWidth(entry) {
  const at = VISUAL_DIMS + 8;
  return ((entry[at] << 8) | entry[at + 1]) >>> 0;
}

function readEntryHeight(entry) {
  const at = VISUAL_DIMS + 8 + 2;
  return ((entry[at] << 8) | entry[at + 1]) >>> 0;
}

function buildMdia(track, totalDuration, sizes, offsets) {
  return buildBox(
    "mdia",
    concat([
      buildBox("mdhd", buildMdhd(track.timescale, totalDuration, track.language)),
      buildBox("hdlr", buildHdlr(track.type)),
      buildBox("minf", buildMinf(track, sizes, offsets)),
    ])
  );
}

function buildMdhd(timescale, duration, language) {
  const b = new Uint8Array(24);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 0);
  dv.setUint32(4, 0);
  dv.setUint32(8, 0);
  dv.setUint32(12, timescale);
  dv.setUint32(16, duration);
  dv.setUint16(20, packLanguage(language));
  dv.setUint16(22, 0);
  return b;
}

function packLanguage(lang) {
  const s = String(lang || "und").toLowerCase().padEnd(3, "d").slice(0, 3);
  return (
    (((s.charCodeAt(0) - 0x60) & 0x1f) << 10) |
    (((s.charCodeAt(1) - 0x60) & 0x1f) << 5) |
    ((s.charCodeAt(2) - 0x60) & 0x1f)
  );
}

function buildHdlr(type) {
  const name = type === HANDLER.AUDIO ? "SoundHandler" : "VideoHandler";
  const nameBytes = new Uint8Array(name.length + 1);
  for (let i = 0; i < name.length; i++) nameBytes[i] = name.charCodeAt(i);
  const head = new Uint8Array(24);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, 0);
  dv.setUint32(4, 0); // pre_defined
  dv.setUint32(8, type === HANDLER.AUDIO ? 0x736f756e : 0x76696465);
  dv.setUint32(12, 0);
  dv.setUint32(16, 0);
  dv.setUint32(20, 0);
  return concat([head, nameBytes]);
}

function buildMinf(track, sizes, offsets) {
  // vmhd (20 bytes) and smhd (16 bytes) share a 4-byte version/flags prologue;
  // every other field is zero for a plain file.
  const mediaHeader = new Uint8Array(track.type === HANDLER.AUDIO ? 16 : 20);
  const dinf = buildBox("dinf", buildBox("dref", buildDref()));
  const stbl = buildBox("stbl", buildStbl(track, sizes, offsets));
  const headerBox = buildBox(track.type === HANDLER.AUDIO ? "smhd" : "vmhd", mediaHeader);
  return concat([headerBox, dinf, stbl]);
}

function buildDref() {
  // One self-contained `url ` entry: flags 1 means "media data is in this file".
  const entry = new Uint8Array(12);
  const dv = new DataView(entry.buffer);
  dv.setUint32(0, 12);
  entry.set([0x75, 0x72, 0x6c, 0x20], 4); // 'url '
  dv.setUint32(8, 1);
  return concat([u32(0), u32(1), entry]);
}

function buildStbl(track, sizes, offsets) {
  const parts = [];
  parts.push(buildBox("stsd", concat([u32(0), u32(1), track.entry])));

  // stts: run-length encoded sample durations.
  const sttsEntries = [];
  for (const s of track.samples) {
    const d = s.duration || 0;
    const last = sttsEntries[sttsEntries.length - 1];
    if (last && last.delta === d) last.count++;
    else sttsEntries.push({ count: 1, delta: d });
  }
  const stts = new Uint8Array(8 + sttsEntries.length * 8);
  const sttsDv = new DataView(stts.buffer);
  sttsDv.setUint32(0, 0);
  sttsDv.setUint32(4, sttsEntries.length);
  sttsEntries.forEach((e, i) => {
    sttsDv.setUint32(8 + i * 8, e.count);
    sttsDv.setUint32(12 + i * 8, e.delta);
  });
  parts.push(buildBox("stts", stts));

  // ctts only when a composition offset exists (video with B-frames).
  if (track.samples.some((s) => s.cts)) {
    const entries = [];
    for (const s of track.samples) {
      const c = s.cts || 0;
      const last = entries[entries.length - 1];
      if (last && last.offset === c) last.count++;
      else entries.push({ count: 1, offset: c });
    }
    const ctts = new Uint8Array(8 + entries.length * 8);
    const dv = new DataView(ctts.buffer);
    dv.setUint32(0, 0);
    dv.setUint32(4, entries.length);
    entries.forEach((e, i) => {
      dv.setUint32(8 + i * 8, e.count);
      dv.setUint32(12 + i * 8, e.offset >>> 0);
    });
    parts.push(buildBox("ctts", ctts));
  }

  // stss only for video, and only when some samples are not sync samples.
  if (track.type === HANDLER.VIDEO) {
    const sync = [];
    track.samples.forEach((s, i) => {
      if (!(s.flags & 0x10000)) sync.push(i + 1);
    });
    if (sync.length && sync.length !== track.samples.length) {
      const stss = new Uint8Array(8 + sync.length * 4);
      const dv = new DataView(stss.buffer);
      dv.setUint32(0, 0);
      dv.setUint32(4, sync.length);
      sync.forEach((n, i) => dv.setUint32(8 + i * 4, n));
      parts.push(buildBox("stss", stss));
    }
  }

  // stsc: one sample per chunk.
  const stsc = new Uint8Array(8 + 12);
  const stscDv = new DataView(stsc.buffer);
  stscDv.setUint32(0, 0);
  stscDv.setUint32(4, 1);
  stscDv.setUint32(8, 1);
  stscDv.setUint32(12, 1);
  stscDv.setUint32(16, 1);
  parts.push(buildBox("stsc", stsc));

  // stsz
  const stsz = new Uint8Array(12 + sizes.length * 4);
  const stszDv = new DataView(stsz.buffer);
  stszDv.setUint32(0, 0);
  stszDv.setUint32(4, 0);
  stszDv.setUint32(8, sizes.length);
  sizes.forEach((s, i) => stszDv.setUint32(12 + i * 4, s));
  parts.push(buildBox("stsz", stsz));

  // stco, widening to co64 when a file would exceed the 32-bit offset space.
  const wide = offsets.some((o) => o > 0xffffffff);
  const chunkCount = offsets.length;
  const stco = new Uint8Array(8 + chunkCount * (wide ? 8 : 4));
  const stcoDv = new DataView(stco.buffer);
  stcoDv.setUint32(0, 0);
  stcoDv.setUint32(4, chunkCount);
  offsets.forEach((o, i) => {
    if (wide) {
      stcoDv.setUint32(8 + i * 8, Math.floor(o / 2 ** 32));
      stcoDv.setUint32(12 + i * 8, o >>> 0);
    } else {
      stcoDv.setUint32(8 + i * 4, o);
    }
  });
  parts.push(buildBox(wide ? "co64" : "stco", stco));

  return concat(parts);
}

function buildFtyp() {
  const major = "isom";
  const brands = ["isom", "iso2", "avc1", "mp41"];
  const b = new Uint8Array(8 + 8 + brands.length * 4);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, b.length);
  b.set([0x66, 0x74, 0x79, 0x70], 4); // 'ftyp'
  b.set([...major].map((c) => c.charCodeAt(0)), 8);
  dv.setUint32(12, 512);
  brands.forEach((brand, i) => {
    b.set([...brand].map((c) => c.charCodeAt(0)), 16 + i * 4);
  });
  return b;
}

function buildBox(type, body) {
  const payload = body instanceof Uint8Array ? body : concat(body);
  const out = new Uint8Array(8 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.byteLength);
  out.set([...type].map((c) => c.charCodeAt(0)), 4);
  out.set(payload, 8);
  return out;
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
}

function concat(parts) {
  const list = parts.filter(Boolean);
  const total = list.reduce((a, p) => a + (p.byteLength || p.length || 0), 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of list) {
    out.set(p, off);
    off += p.byteLength || p.length || 0;
  }
  return out;
}
