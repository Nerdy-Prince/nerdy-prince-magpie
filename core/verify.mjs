// ---------------------------------------------------------------------------
// Structural verification of a finished download.
//
// Runs inside the extension before the file is handed to chrome.downloads, so
// a truncated or misplaced download is reported as VERIFY_FAILED instead of
// being saved as a silently broken file.
//
// Both checks stream or sample rather than assuming, and both return reasons
// as well as a boolean so the panel can explain the failure.
// ---------------------------------------------------------------------------

import { readFourcc, readU32 } from "./bytes.mjs";
import { sniffContainer } from "./sniff.mjs";

export const TS_PACKET_SIZE = 188;

/**
 * MPEG-TS structural check.
 *
 * A well-formed transport stream is a whole number of 188-byte packets, each
 * starting with sync byte 0x47. We check the first packet, the last packet and
 * a sample of packets across the file (checking every one is O(n) over a file
 * that may be gigabytes; sampling catches every realistic truncation because
 * a truncation shifts every later boundary).
 *
 * For a streaming check pass `{ totalSize }` and the first+last chunks only.
 */
export function checkTs(bytes, opts = {}) {
  const b = bytes;
  const len = opts.totalSize != null ? opts.totalSize : b.length;
  const reasons = [];

  if (len === 0) return { ok: false, reasons: ["empty stream"] };
  if (len % TS_PACKET_SIZE !== 0) {
    reasons.push(`size ${len} is not a multiple of ${TS_PACKET_SIZE} (remainder ${len % TS_PACKET_SIZE})`);
  }

  const sampleLimit = opts.sampleCount || 16;
  const sampleStep = Math.max(1, Math.floor(len / TS_PACKET_SIZE / sampleLimit));

  for (let pkt = 0; pkt < len / TS_PACKET_SIZE; pkt += sampleStep) {
    const off = pkt * TS_PACKET_SIZE;
    if (off >= b.length) break;
    if (b[off] !== 0x47) {
      reasons.push(`no 0x47 sync byte at offset ${off} (packet ${pkt})`);
      break;
    }
  }

  // Always check the very first and very last packet explicitly: sampling
  // alone can miss a truncated tail when the remainder is a multiple of 188.
  if (b.length >= TS_PACKET_SIZE && b[0] !== 0x47) {
    if (!reasons.some((r) => r.includes("offset 0 "))) reasons.push("no 0x47 sync byte at offset 0");
  }
  const lastOff = Math.floor((len - 1) / TS_PACKET_SIZE) * TS_PACKET_SIZE;
  if (lastOff < b.length && b[lastOff] !== 0x47) {
    reasons.push(`no 0x47 sync byte at the last packet (offset ${lastOff})`);
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * ISO-BMFF (MP4) box walk.
 *
 * Returns { ok, boxes, reasons, hasMoov }. `boxes` lists top-level fourccs so
 * callers (and tests) can assert structure. A file is accepted when every box
 * is well-formed and a `moov` box is present before any `mdat` that follows it
 * (players need moov; a truncated download usually loses moov when it was
 * written at the end, which is exactly the case we must catch).
 */
export function parseMp4Boxes(bytes) {
  const b = bytes;
  const boxes = [];
  const reasons = [];
  let off = 0;

  while (off < b.length) {
    if (off + 8 > b.length) {
      reasons.push(`truncated box header at offset ${off}`);
      break;
    }
    let size = readU32(b, off);
    const type = readFourcc(b, off + 4);
    let header = 8;

    if (size === 1) {
      // 64-bit largesize
      if (off + 16 > b.length) {
        reasons.push(`truncated 64-bit box header at offset ${off}`);
        break;
      }
      const hi = readU32(b, off + 8);
      const lo = readU32(b, off + 12);
      size = hi * 2 ** 32 + lo;
      header = 16;
      if (!Number.isSafeInteger(size)) {
        reasons.push(`box '${type}' largesize exceeds safe integer range`);
        break;
      }
    } else if (size === 0) {
      // box extends to end of file
      size = b.length - off;
    }

    if (size < header) {
      reasons.push(`box '${type}' at ${off} has invalid size ${size}`);
      break;
    }
    if (off + size > b.length) {
      reasons.push(`box '${type}' at ${off} claims ${size} bytes but only ${b.length - off} remain`);
      break;
    }

    boxes.push({ type, offset: off, size });
    off += size;
  }

  const hasMoov = boxes.some((x) => x.type === "moov");
  const hasFtyp = boxes.some((x) => x.type === "ftyp");
  const hasMdat = boxes.some((x) => x.type === "mdat");
  const hasMoof = boxes.some((x) => x.type === "moof");
  if (!hasMoov) reasons.push("no moov box");
  if (!hasMdat && !hasMoof) {
    reasons.push("no mdat/moof box (no media data)");
  }

  return { ok: reasons.length === 0, boxes, reasons, hasMoov, hasFtyp, hasMdat, hasMoof };
}

/** High-level dispatcher used by the pipeline. */
export function verifyOutput(kind, bytes, opts = {}) {
  if (kind === "ts") {
    const r = checkTs(bytes, opts);
    return { ok: r.ok, format: "ts", reasons: r.reasons };
  }
  if (kind === "mp4") {
    const r = parseMp4Boxes(bytes);
    return { ok: r.ok, format: "mp4", reasons: r.reasons, boxes: r.boxes.map((x) => x.type) };
  }
  return { ok: false, format: kind, reasons: [`unknown output format ${kind}`] };
}

/**
 * Streaming verification — verifies a finished download WITHOUT reading the
 * whole file into memory.
 *
 * Why: reading a multi-GB HLS/DASH download (or a long live recording) into one
 * Uint8Array in the offscreen renderer made it OOM-killed exactly at the
 * VERIFYING/FINALIZING step, when the bytes were already safely on disk. The TS
 * and MP4 checks are both position-based, so they can be satisfied from a small
 * head chunk, a small tail chunk, and a handful of sampled windows.
 *
 * @param {"ts"|"mp4"} kind
 * @param {number} totalSize bytes on disk
 * @param {(start:number,end:number)=>Promise<Uint8Array>} readRange
 */
export async function verifyOutputStream(kind, totalSize, readRange) {
  const SIZE = Number(totalSize) || 0;
  if (SIZE <= 0) return { ok: false, format: kind, reasons: ["empty stream"] };

  if (kind === "ts") {
    const reasons = [];
    if (SIZE % TS_PACKET_SIZE !== 0) {
      reasons.push(`size ${SIZE} is not a multiple of ${TS_PACKET_SIZE} (remainder ${SIZE % TS_PACKET_SIZE})`);
    }
    // First and last packets are the decisive ones for a truncated tail.
    const first = await readRange(0, Math.min(SIZE, TS_PACKET_SIZE * 4));
    if (first[0] !== 0x47) reasons.push("no 0x47 sync byte at offset 0");
    const lastOff = Math.floor((SIZE - 1) / TS_PACKET_SIZE) * TS_PACKET_SIZE;
    const tail = await readRange(lastOff, Math.min(SIZE, lastOff + TS_PACKET_SIZE * 2));
    if (tail.length && tail[0] !== 0x47) {
      reasons.push(`no 0x47 sync byte at the last packet (offset ${lastOff})`);
    }
    // A few mid-file sample windows catch a misalignment that landed on a
    // packet boundary (a splice), which size+edges alone would miss.
    const samples = 6;
    for (let i = 1; i <= samples; i++) {
      const off = Math.floor((SIZE / (samples + 1)) * i);
      const aligned = Math.floor(off / TS_PACKET_SIZE) * TS_PACKET_SIZE;
      if (aligned <= 0 || aligned + 1 >= SIZE) continue;
      const win = await readRange(aligned, aligned + 1);
      if (win.length && win[0] !== 0x47) {
        reasons.push(`no 0x47 sync byte at sampled offset ${aligned}`);
        break;
      }
    }
    return { ok: reasons.length === 0, format: "ts", reasons };
  }

  if (kind === "mp4") {
    // First identify what the file actually is from its opening bytes. A file
    // that is really MPEG-TS or WebM/HTML mislabelled as MP4 explains itself
    // clearly ("no moov box" alone sent people hunting for a corrupt MP4 when
    // the file was a segment or an error page).
    let sniff = null;
    try {
      const head = await readRange(0, Math.min(SIZE, 64 * 1024));
      sniff = sniffContainer(head);
    } catch {
      /* fall back to the box walk */
    }
    if (sniff && sniff.kind === "ts") {
      return { ok: false, format: "mp4", reasons: ["file is MPEG-TS, not MP4"], boxes: [], sniff };
    }
    if (sniff && sniff.kind === "empty") {
      return { ok: false, format: "mp4", reasons: ["empty stream"], boxes: [], sniff };
    }
    if (sniff && ["webm", "mkv", "flv", "ogg", "html"].includes(sniff.kind)) {
      return { ok: false, format: "mp4", reasons: [`file is ${sniff.kind}, not MP4`], boxes: [], sniff };
    }

    // Walk top-level box headers by reading only 16 bytes per box (size+type,
    // plus a 64-bit largesize when present). This visits every box boundary but
    // reads a few dozen bytes each, never the payload.
    const reasons = [];
    const boxes = [];
    let off = 0;
    let guard = 0;
    while (off < SIZE && guard++ < 100000) {
      const head = await readRange(off, Math.min(SIZE, off + 16));
      if (head.length < 8) {
        reasons.push(`truncated box header at offset ${off}`);
        break;
      }
      let size = readU32(head, 0);
      const type = readFourcc(head, 4);
      let header = 8;
      if (size === 1) {
        if (head.length < 16) {
          reasons.push(`truncated 64-bit box header at offset ${off}`);
          break;
        }
        const hi = readU32(head, 8);
        const lo = readU32(head, 12);
        size = hi * 2 ** 32 + lo;
        header = 16;
        if (!Number.isSafeInteger(size)) {
          reasons.push(`box '${type}' largesize exceeds safe integer range`);
          break;
        }
      } else if (size === 0) {
        size = SIZE - off;
      }
      if (size < header) {
        reasons.push(`box '${type}' at ${off} has invalid size ${size}`);
        break;
      }
      if (off + size > SIZE) {
        reasons.push(`box '${type}' at ${off} claims ${size} bytes but only ${SIZE - off} remain`);
        break;
      }
      boxes.push({ type, offset: off, size });
      off += size;
    }
    const hasMoov = boxes.some((x) => x.type === "moov");
    const hasMdat = boxes.some((x) => x.type === "mdat");
    const hasMoof = boxes.some((x) => x.type === "moof");
    if (!hasMoov) {
      const fragmentOnly = hasMoof && !hasMoov;
      reasons.push(
        fragmentOnly
          ? "no moov box (this is a single fragmented-MP4 segment, not a complete video)"
          : "no moov box"
      );
    }
    if (!hasMdat && !hasMoof) {
      reasons.push("no mdat/moof box (no media data)");
    }
    return { ok: reasons.length === 0, format: "mp4", reasons, boxes: boxes.map((x) => x.type), hasMoov, hasMoof, hasMdat };
  }

  return { ok: false, format: kind, reasons: [`unknown output format ${kind}`] };
}
