// ---------------------------------------------------------------------------
// MPEG-TS (transport stream) -> plain MP4 remuxing.
//
// HLS streams whose segments are MPEG-TS (the common shape on X/Twitter and
// many CDNs) used to be saved byte-for-byte as `.ts` — or worse, an
// extensionless URL that served `video/mp2t` landed as `.mp4` while the bytes
// were really a transport stream. Many players (and phones) refuse that.
//
// This module parses the transport stream and writes a standard, non-fragmented
// MP4 (`ftyp` + `moov` + `mdat`) with the coded samples copied verbatim:
//
//   * H.264/AVC video (stream_type 0x1b): Annex-B NAL units -> AVCC samples,
//     SPS/PPS turned into an `avcC` box, PTS/DTS kept (so B-frames stay exact).
//   * AAC audio (stream_type 0x0f, ADTS): ADTS headers stripped, each raw AAC
//     frame becomes one sample, an `esds` / AudioSpecificConfig is synthesised.
//
// There is NO re-encode: picture and sound bytes are identical to the source;
// only the container changes. If the stream uses a codec this remuxer cannot
// carry (e.g. HEVC), `convertTsToMp4` throws and the caller keeps the `.ts`.
//
// Pure module — no chrome.*, no DOM, no Node Buffer — so it runs unchanged in
// the offscreen document and under `node --test`.
// ---------------------------------------------------------------------------

import { muxTracks, HANDLER } from "./mp4.mjs";

const TS_PACKET = 188;
const TS_SYNC = 0x47;

const H264_STREAM_TYPE = 0x1b;
const AAC_ADTS_STREAM_TYPE = 0x0f;

const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// ---------------------------------------------------------------------------
// Small byte helpers (no Buffer in the extension)
// ---------------------------------------------------------------------------

function concat(parts) {
  let total = 0;
  for (const p of parts) total += p ? p.byteLength || p.length || 0 : 0;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    if (!p) continue;
    const u = p instanceof Uint8Array ? p : new Uint8Array(p);
    out.set(u, off);
    off += u.byteLength;
  }
  return out;
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
}

function u16(n) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n & 0xffff);
  return b;
}

function fourccBytes(type) {
  const b = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) b[i] = type.charCodeAt(i) & 0xff;
  return b;
}

function box(type, payload) {
  const body = payload instanceof Uint8Array ? payload : concat(payload || []);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, body.byteLength + 8);
  head.set(fourccBytes(type), 4);
  return concat([head, body]);
}

// ---------------------------------------------------------------------------
// Transport stream sniffing
// ---------------------------------------------------------------------------

/** Offset of the first 188-byte TS packet (0 for a clean stream), or -1. */
export function findTsSyncOffset(bytes) {
  if (!bytes || bytes.length < TS_PACKET * 2) return -1;
  const limit = Math.min(bytes.length - TS_PACKET * 2, TS_PACKET);
  for (let off = 0; off < limit; off += 1) {
    if (bytes[off] === TS_SYNC && bytes[off + TS_PACKET] === TS_SYNC && bytes[off + TS_PACKET * 2] === TS_SYNC) {
      return off;
    }
  }
  return -1;
}

/** True when these bytes look like an MPEG transport stream. */
export function isMpegTs(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
  return findTsSyncOffset(bytes) >= 0;
}

// ---------------------------------------------------------------------------
// TS demux: PAT / PMT, then PES payloads per PID
// ---------------------------------------------------------------------------

function parseTsPackets(bytes) {
  const sync = findTsSyncOffset(bytes);
  if (sync < 0) throw new Error("not an MPEG-TS stream");

  const pmtPids = new Set();
  const streams = new Map(); // pid -> { type }
  const pesByPid = new Map(); // pid -> [{ pts, dts, plen, hlen, payload }]
  const active = new Map(); // pid -> in-progress PES
  const lastCC = new Map();

  const finishPes = (pid) => {
    const cur = active.get(pid);
    if (!cur) return;
    active.delete(pid);
    let payload = concat(cur.chunks);
    if (cur.plen > 0) {
      const want = Math.max(0, cur.plen - 3 - cur.hlen);
      if (payload.length > want) payload = payload.subarray(0, want);
    }
    if (!payload.length) return;
    let list = pesByPid.get(pid);
    if (!list) {
      list = [];
      pesByPid.set(pid, list);
    }
    list.push({ pts: cur.pts, dts: cur.dts, payload });
  };

  for (let off = sync; off + TS_PACKET <= bytes.length; off += TS_PACKET) {
    if (bytes[off] !== TS_SYNC) continue; // lost sync on a damaged packet
    const b1 = bytes[off + 1];
    const b2 = bytes[off + 2];
    const b3 = bytes[off + 3];
    const pusi = (b1 & 0x40) !== 0;
    const pid = ((b1 & 0x1f) << 8) | b2;
    const afc = (b3 >> 4) & 3;
    const cc = b3 & 0x0f;
    let p = off + 4;
    if (afc & 2) {
      if (p >= off + TS_PACKET) continue;
      const afl = bytes[p];
      p += 1 + afl;
    }
    if (!(afc & 1) || p >= off + TS_PACKET) continue;
    const packetEnd = off + TS_PACKET;

    // Duplicate transport packets carry the same continuity counter; drop them
    // (a repeated PUSI is never a continuation, so leave that to the parse).
    if (!pusi && lastCC.get(pid) === cc) continue;
    lastCC.set(pid, cc);

    if (pid === 0) {
      if (!pusi) continue;
      const ptr = bytes[p];
      const q = p + 1 + ptr;
      if (q + 8 > packetEnd) continue;
      if (bytes[q] !== 0x00) continue; // PAT table_id
      const sectionLen = ((bytes[q + 1] & 0x0f) << 8) | bytes[q + 2];
      const sectionEnd = Math.min(packetEnd, q + 3 + sectionLen - 4); // drop CRC
      for (let r = q + 8; r + 4 <= sectionEnd; r += 4) {
        const program = (bytes[r] << 8) | bytes[r + 1];
        const mapPid = ((bytes[r + 2] & 0x1f) << 8) | bytes[r + 3];
        if (program !== 0) pmtPids.add(mapPid);
      }
      continue;
    }

    if (pmtPids.has(pid)) {
      if (!pusi) continue;
      const ptr = bytes[p];
      const q = p + 1 + ptr;
      if (q + 12 > packetEnd) continue;
      if (bytes[q] !== 0x02) continue; // PMT table_id
      const sectionLen = ((bytes[q + 1] & 0x0f) << 8) | bytes[q + 2];
      const sectionEnd = Math.min(packetEnd, q + 3 + sectionLen - 4);
      const programInfoLen = ((bytes[q + 10] & 0x0f) << 8) | bytes[q + 11];
      let r = q + 12 + programInfoLen;
      while (r + 5 <= sectionEnd) {
        const streamType = bytes[r];
        const esPid = ((bytes[r + 1] & 0x1f) << 8) | bytes[r + 2];
        const esInfoLen = ((bytes[r + 3] & 0x0f) << 8) | bytes[r + 4];
        if (!streams.has(esPid)) streams.set(esPid, { type: streamType });
        r += 5 + esInfoLen;
      }
      continue;
    }

    if (!streams.has(pid)) continue;

    if (pusi) {
      finishPes(pid);
      // A PES header starts with 00 00 01 stream_id.
      if (p + 9 <= packetEnd && bytes[p] === 0 && bytes[p + 1] === 0 && bytes[p + 2] === 1) {
        const plen = (bytes[p + 4] << 8) | bytes[p + 5];
        const flags = bytes[p + 7];
        const hlen = bytes[p + 8];
        let pts = null;
        let dts = null;
        if (flags & 0x80 && p + 14 <= packetEnd) {
          pts =
            ((bytes[p + 9] & 0x0e) << 29) |
            (bytes[p + 10] << 22) |
            ((bytes[p + 11] & 0xfe) << 14) |
            (bytes[p + 12] << 7) |
            ((bytes[p + 13] & 0xfe) >> 1);
          pts = pts >>> 0;
        }
        if ((flags & 0xc0) === 0xc0 && p + 19 <= packetEnd) {
          dts =
            ((bytes[p + 14] & 0x0e) << 29) |
            (bytes[p + 15] << 22) |
            ((bytes[p + 16] & 0xfe) << 14) |
            (bytes[p + 17] << 7) |
            ((bytes[p + 18] & 0xfe) >> 1);
          dts = dts >>> 0;
        }
        const payloadStart = p + 9 + hlen;
        const chunks = payloadStart < packetEnd ? [bytes.subarray(payloadStart, packetEnd)] : [];
        active.set(pid, { pts, dts, plen, hlen, chunks });
      }
    } else {
      const cur = active.get(pid);
      if (cur) cur.chunks.push(bytes.subarray(p, packetEnd));
    }
  }

  for (const pid of [...active.keys()]) finishPes(pid);
  return { streams, pesByPid };
}

// ---------------------------------------------------------------------------
// H.264 (Annex-B) -> avcC + AVCC samples
// ---------------------------------------------------------------------------

/** Split an Annex-B byte range into NAL units (each including its header byte). */
export function splitAnnexB(buf) {
  const nals = [];
  let i = 0;
  const n = buf.length;
  while (i + 3 <= n) {
    let sc = -1;
    let scLen = 0;
    for (; i + 3 <= n; i += 1) {
      if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
        sc = i;
        scLen = 3;
        break;
      }
      if (i + 4 <= n && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
        sc = i;
        scLen = 4;
        break;
      }
    }
    if (sc < 0) break;
    const start = sc + scLen;
    let j = start;
    while (j + 3 <= n) {
      if (buf[j] === 0 && buf[j + 1] === 0 && (buf[j + 2] === 1 || (j + 4 <= n && buf[j + 2] === 0 && buf[j + 3] === 1))) {
        break;
      }
      j += 1;
    }
    const end = j + 3 > n ? n : j;
    if (end > start) nals.push(buf.subarray(start, end));
    i = end;
  }
  return nals;
}

function rbspOf(nal) {
  // Drop the NAL header byte and undo emulation-prevention bytes (00 00 03 -> 00 00).
  const out = [];
  for (let i = 1; i < nal.length; i += 1) {
    if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out.push(nal[i]);
  }
  return new Uint8Array(out);
}

class BitReader {
  constructor(bytes) {
    this.b = bytes;
    this.bit = 0;
  }
  u(n) {
    let v = 0;
    for (let i = 0; i < n; i += 1) {
      v = (v << 1) | ((this.b[this.bit >> 3] >> (7 - (this.bit & 7))) & 1);
      this.bit += 1;
    }
    return v;
  }
  ue() {
    let zeros = 0;
    while (this.u(1) === 0) zeros += 1;
    return (1 << zeros) - 1 + (zeros ? this.u(zeros) : 0);
  }
  se() {
    const v = this.ue();
    return v % 2 ? (v + 1) >> 1 : -(v >> 1);
  }
}

/** Read width/height from an H.264 SPS NAL (header byte included). */
export function parseSpsSize(nal) {
  const rbsp = rbspOf(nal);
  const r = new BitReader(rbsp);
  const profile = r.u(8);
  r.u(8); // constraint flags
  r.u(8); // level_idc
  r.ue(); // seq_parameter_set_id

  let chromaFormat = 1;
  let separateColourPlane = 0;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chromaFormat = r.ue();
    if (chromaFormat === 3) separateColourPlane = r.u(1);
    r.ue(); // bit_depth_luma_minus8
    r.ue(); // bit_depth_chroma_minus8
    r.u(1); // qpprime_y_zero_transform_bypass_flag
    if (r.u(1)) {
      // seq_scaling_matrix_present_flag
      const n = chromaFormat !== 3 ? 8 : 12;
      for (let i = 0; i < n; i += 1) {
        if (!r.u(1)) continue;
        let last = 8;
        let next = 8;
        const m = i < 6 ? 16 : 64;
        for (let j = 0; j < m; j += 1) {
          if (next !== 0) next = (last + r.se() + 256) % 256;
          last = next || last;
        }
      }
    }
  }
  r.ue(); // log2_max_frame_num_minus4
  const pocType = r.ue();
  if (pocType === 0) {
    r.ue(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (pocType === 1) {
    r.u(1);
    r.se();
    r.se();
    const k = r.ue();
    for (let i = 0; i < k; i += 1) r.se();
  }
  r.ue(); // max_num_ref_frames
  r.u(1); // gaps_in_frame_num_value_allowed_flag
  const wMbs = r.ue();
  const hMap = r.ue();
  const frameMbsOnly = r.u(1);
  if (!frameMbsOnly) r.u(1); // mb_adaptive_frame_field_flag
  r.u(1); // direct_8x8_inference_flag
  let cropLeft = 0;
  let cropRight = 0;
  let cropTop = 0;
  let cropBottom = 0;
  if (r.u(1)) {
    cropLeft = r.ue();
    cropRight = r.ue();
    cropTop = r.ue();
    cropBottom = r.ue();
  }
  const subW = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
  const subH = chromaFormat === 1 ? 2 : 1;
  const noChroma = chromaFormat === 0 || separateColourPlane === 1;
  const cropUnitX = noChroma ? 1 : subW;
  const cropUnitY = (noChroma ? 1 : subH) * (2 - frameMbsOnly);
  const width = (wMbs + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
  const height = (2 - frameMbsOnly) * (hMap + 1) * 16 - (cropTop + cropBottom) * cropUnitY;
  return { width: Math.max(2, width), height: Math.max(2, height) };
}

function buildAvcC(spsList, ppsList) {
  const first = spsList[0];
  const parts = [
    new Uint8Array([1, first[1] || 0x42, first[2] || 0, first[3] || 0x1f, 0xff, 0xe0 | (spsList.length & 0x1f)]),
  ];
  for (const sps of spsList) parts.push(u16(sps.length), sps);
  parts.push(new Uint8Array([ppsList.length & 0xff]));
  for (const pps of ppsList) parts.push(u16(pps.length), pps);
  return concat(parts);
}

function makeAvc1Entry(width, height, avcC) {
  const head = new Uint8Array(78);
  const dv = new DataView(head.buffer);
  dv.setUint16(6, 1); // data_reference_index
  dv.setUint16(24, width);
  dv.setUint16(26, height);
  dv.setUint32(28, 0x00480000); // 72 dpi
  dv.setUint32(32, 0x00480000);
  dv.setUint16(40, 1); // frame_count
  dv.setUint16(74, 0x0018); // depth
  dv.setInt16(76, -1); // pre_defined
  return box("avc1", concat([head, box("avcC", avcC)]));
}

// ---------------------------------------------------------------------------
// AAC (ADTS) -> raw AAC samples + esds entry
// ---------------------------------------------------------------------------

function buildEsds(asc) {
  const dsi = concat([new Uint8Array([0x05, asc.length]), asc]);
  const dcPayload = concat([
    new Uint8Array([0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), // objectType=MPEG-4 Audio, streamType=audio
    dsi,
  ]);
  const dc = concat([new Uint8Array([0x04, dcPayload.length]), dcPayload]);
  const slc = new Uint8Array([0x06, 0x01, 0x02]);
  const esPayload = concat([new Uint8Array([0x00, 0x01, 0x00]), dc, slc]); // ES_ID=1, flags=0
  const es = concat([new Uint8Array([0x03, esPayload.length]), esPayload]);
  return box("esds", concat([u32(0), es]));
}

function makeMp4aEntry(sampleRate, channels, asc) {
  const head = new Uint8Array(28);
  const dv = new DataView(head.buffer);
  dv.setUint16(6, 1); // data_reference_index
  dv.setUint16(16, channels & 0xffff);
  dv.setUint16(18, 16); // samplesize
  dv.setUint32(24, (sampleRate * 65536) >>> 0);
  return box("mp4a", concat([head, buildEsds(asc)]));
}

/** Parse ADTS frames out of one concatenated audio byte stream. */
function parseAdts(buf) {
  const frames = [];
  let i = 0;
  let first = null;
  while (i + 7 <= buf.length) {
    // Sync word 12 bits + layer must be 0.
    if (buf[i] !== 0xff || (buf[i + 1] & 0xf6) !== 0xf0) {
      i += 1;
      continue;
    }
    const profile = (buf[i + 2] >> 6) & 3;
    const srIdx = (buf[i + 2] >> 2) & 0x0f;
    const chanCfg = ((buf[i + 2] & 1) << 2) | ((buf[i + 3] >> 6) & 3);
    const frameLen = ((buf[i + 3] & 3) << 11) | (buf[i + 4] << 3) | ((buf[i + 5] >> 5) & 7);
    const headerLen = (buf[i + 1] & 1) === 0 ? 9 : 7;
    const blocks = buf[i + 6] & 3;
    if (frameLen < headerLen || i + frameLen > buf.length) {
      // A truncated tail or garbage: stop rather than mis-slice.
      if (frameLen < headerLen) {
        i += 1;
        continue;
      }
      break;
    }
    if (!first) first = { profile, srIdx, chanCfg };
    frames.push({
      payload: buf.subarray(i + headerLen, i + frameLen),
      duration: 1024 * (blocks + 1),
    });
    i += frameLen;
  }
  return { frames, first };
}

// ---------------------------------------------------------------------------
// Public conversion entry point
// ---------------------------------------------------------------------------

/**
 * Remux MPEG-TS bytes into a plain MP4.
 *
 * Returns `{ bytes, hasVideo, hasAudio }`. Throws when the stream carries no
 * track this remuxer can copy (for example HEVC video); callers keep the
 * original `.ts` in that case.
 */
export function convertTsToMp4(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
  const { streams, pesByPid } = parseTsPackets(bytes);

  let videoPid = -1;
  let audioPid = -1;
  let otherVideoType = null;
  for (const [pid, st] of streams) {
    if (st.type === H264_STREAM_TYPE && videoPid < 0) videoPid = pid;
    else if (st.type === AAC_ADTS_STREAM_TYPE && audioPid < 0) audioPid = pid;
    else if (videoPid < 0 && (st.type === 0x24 || st.type === 0x02 || st.type === 0x01 || st.type === 0x10)) {
      otherVideoType = st.type;
    }
  }

  const tracks = [];
  let hasVideo = false;
  let hasAudio = false;

  // ---- Video (H.264) ------------------------------------------------------
  if (videoPid >= 0) {
    const pesList = pesByPid.get(videoPid) || [];
    const frames = [];
    for (const pes of pesList) {
      const nals = splitAnnexB(pes.payload);
      if (!nals.length) continue;
      const pts = pes.pts;
      const dts = pes.dts != null ? pes.dts : pts;
      if (pts == null && frames.length) {
        // Continuation PES without a timestamp: belongs to the previous frame.
        for (const n of nals) frames[frames.length - 1].nals.push(n);
        continue;
      }
      frames.push({ pts: pts ?? 0, dts: dts ?? 0, nals });
    }

    // Collect parameter sets for avcC.
    const spsList = [];
    const ppsList = [];
    for (const fr of frames) {
      for (const n of fr.nals) {
        const t = n[0] & 0x1f;
        if (t === 7 && !spsList.some((x) => x.length === n.length && x.every((v, k) => v === n[k]))) spsList.push(n);
        if (t === 8 && !ppsList.some((x) => x.length === n.length && x.every((v, k) => v === n[k]))) ppsList.push(n);
      }
    }
    if (frames.length && (!spsList.length || !ppsList.length)) {
      throw new Error("H.264 stream is missing SPS/PPS");
    }
    if (spsList.length && ppsList.length) {
      const size = parseSpsSize(spsList[0]);
      // Only frames that actually carry coded picture data become samples;
      // parameter-set-only AUs are carried by `avcC` above.
      const vclFrames = frames.filter((fr) =>
        fr.nals.some((n) => {
          const t = n[0] & 0x1f;
          return t >= 1 && t <= 5;
        }),
      );
      // Stable decode order by DTS (arrival order is normally already this).
      const ordered = [...vclFrames].sort((a, b) => a.dts - b.dts);
      const diffs = [];
      for (let i = 1; i < ordered.length; i += 1) {
        const d = ordered[i].dts - ordered[i - 1].dts;
        if (d > 0) diffs.push(d);
      }
      diffs.sort((a, b) => a - b);
      const fallbackDur = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 3000;
      let lastDur = fallbackDur;
      const rawCts = [];
      const samples = ordered.map((fr, i) => {
        let dur = fallbackDur;
        if (i + 1 < ordered.length) {
          const d = ordered[i + 1].dts - fr.dts;
          if (d > 0) dur = d;
        } else if (ordered.length > 1) {
          dur = lastDur;
        }
        lastDur = dur;
        const parts = [];
        let isKey = false;
        for (const n of fr.nals) {
          const t = n[0] & 0x1f;
          if (t === 5) isKey = true;
          if (t === 9 || t === 7 || t === 8) continue; // AUD / parameter sets travel in avcC
          parts.push(u32(n.length), n);
        }
        rawCts.push(fr.pts - fr.dts);
        return {
          data: concat(parts),
          duration: Math.max(1, dur),
          flags: isKey ? 0 : 0x10000,
          cts: 0,
        };
      });
      let minCts = 0;
      for (const c of rawCts) if (c < minCts) minCts = c;
      for (let i = 0; i < samples.length; i += 1) samples[i].cts = rawCts[i] - minCts;

      const usable = samples.filter((s) => s.data.byteLength > 0);
      if (usable.length) {
        const avcC = buildAvcC(spsList.slice(0, 4), ppsList.slice(0, 4));
        tracks.push({
          type: HANDLER.VIDEO,
          timescale: 90000,
          entry: makeAvc1Entry(size.width, size.height, avcC),
          samples: usable.map((s) => ({ data: s.data, duration: s.duration, flags: s.flags, cts: s.cts })),
          language: "und",
        });
        hasVideo = true;
      }
    }
  }

  // ---- Audio (AAC ADTS) ---------------------------------------------------
  if (audioPid >= 0) {
    const pesList = pesByPid.get(audioPid) || [];
    const all = concat(pesList.map((p) => p.payload));
    const { frames, first } = parseAdts(all);
    if (frames.length && first) {
      const sampleRate = AAC_SAMPLE_RATES[first.srIdx] || 44100;
      const channels = first.chanCfg || 2;
      const objType = first.profile + 1;
      const asc = new Uint8Array([
        ((objType & 0x1f) << 3) | (first.srIdx >> 1),
        ((first.srIdx & 1) << 7) | ((channels & 0x0f) << 3),
      ]);
      tracks.push({
        type: HANDLER.AUDIO,
        timescale: sampleRate,
        entry: makeMp4aEntry(sampleRate, channels, asc),
        samples: frames.map((f) => ({
          data: f.payload,
          duration: f.duration,
          flags: 0,
          cts: 0,
        })),
        language: "und",
      });
      hasAudio = true;
    }
  }

  if (!tracks.length) {
    if (otherVideoType != null) {
      throw new Error(`unsupported TS video codec (stream type 0x${otherVideoType.toString(16)})`);
    }
    throw new Error("no H.264/AAC tracks found in TS stream");
  }

  // A transport stream that carries a video PID must never be converted into
  // an audio-only MP4. An H.264 stream whose SPS/PPS/frames were not usable
  // (or a codec we cannot copy, e.g. HEVC) used to fall through with only the
  // AAC track, and the user got a playable `.mp4` with sound and no picture.
  // Keeping the original `.ts` is honest; silently dropping the video is not.
  if (!hasVideo) {
    if (otherVideoType != null) {
      throw new Error(`unsupported TS video codec (stream type 0x${otherVideoType.toString(16)})`);
    }
    if (videoPid >= 0) {
      throw new Error("TS video track could not be extracted (no usable H.264 samples)");
    }
  }

  return { bytes: muxTracks(tracks), hasVideo, hasAudio };
}

/** Convenience wrapper returning only the MP4 bytes. */
export function remuxTsToMp4(input) {
  return convertTsToMp4(input).bytes;
}
