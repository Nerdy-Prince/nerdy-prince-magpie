// ---------------------------------------------------------------------------
// Unit tests for the MPEG-TS -> MP4 remuxer and the fragmented-MP4 rewrite.
//
// These run against the REAL MPEG-TS fixtures (produced by ffmpeg) and the
// Fragmented MP4 fixtures/downloads, so the parser is tested on what encoders
// actually emit — not hand-written synthetic packets.
//
// Run: node --test tests/ts.test.mjs
// ---------------------------------------------------------------------------

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  findTsSyncOffset,
  isMpegTs,
  splitAnnexB,
  parseSpsSize,
  convertTsToMp4,
  remuxTsToMp4,
} from "../core/ts.mjs";
import {
  parseTracks,
  extractSamples,
  remuxMp4ToPlain,
  isFragmentedMp4,
  HANDLER,
  boxes,
  findBoxes,
} from "../core/mp4.mjs";
import { readU32 } from "../core/bytes.mjs";
import { verifyOutput, verifyOutputStream } from "../core/verify.mjs";
import { sniffContainer, isFragmentFilename } from "../core/sniff.mjs";
import { isAudioRenditionUrl } from "../core/hls.mjs";
import { classify } from "../core/classify.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FX = path.join(__dirname, "fixtures");
const readBin = (p) => new Uint8Array(fs.readFileSync(p));
const expected = (name) => readBin(path.join(FX, "expected", name));
const exists = (p) => fs.existsSync(p);

// ===========================================================================
// Sniffing and low-level parsing
// ===========================================================================

test("isMpegTs accepts a real MPEG-TS file and rejects MP4/WebM/empty bytes", () => {
  assert.equal(isMpegTs(expected("hls_ts.ts")), true);
  assert.equal(isMpegTs(expected("hls_fmp4.mp4")), false);
  assert.equal(isMpegTs(expected("direct.mp4")), false);
  assert.equal(isMpegTs(new Uint8Array(0)), false);
  assert.equal(isMpegTs(new Uint8Array(1024).fill(0x11)), false);
  assert.equal(findTsSyncOffset(expected("hls_ts.ts")), 0);
});

test("splitAnnexB splits 3- and 4-byte start codes into NAL units", () => {
  const stream = new Uint8Array([
    0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e,
    0, 0, 1, 0x68, 0xce, 0x38, 0x80,
    0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21,
  ]);
  const nals = splitAnnexB(stream);
  assert.equal(nals.length, 3);
  assert.equal(nals[0][0], 0x67);
  assert.equal(nals[1][0], 0x68);
  assert.equal(nals[2][0], 0x65);
});

// ===========================================================================
// MPEG-TS -> plain MP4
// ===========================================================================

test("convertTsToMp4 remuxes the HLS MPEG-TS fixture into a valid plain MP4", () => {
  const ts = expected("hls_ts.ts");
  const result = convertTsToMp4(ts);

  assert.equal(result.hasVideo, true);
  assert.equal(result.hasAudio, true);
  assert.ok(result.bytes instanceof Uint8Array);
  assert.equal(isMpegTs(result.bytes), false, "output is no longer a transport stream");

  const info = parseTracks(result.bytes);
  assert.deepEqual(info.tracks.map((t) => t.type), ["vide", "soun"]);
  assert.equal(info.video.codec, "avc1");
  assert.equal(info.audio.codec, "mp4a");
  assert.equal(info.video.width, 480);
  assert.equal(info.video.height, 270);
  assert.equal(info.audio.sampleRate, 44100);
  assert.equal(info.audio.channels, 2);

  const verify = verifyOutput("mp4", result.bytes);
  assert.equal(verify.ok, true, verify.reasons.join("; "));
  assert.ok(verify.boxes.includes("moov"));
  assert.ok(verify.boxes.includes("mdat"));
});

test("the TS -> MP4 remux keeps every coded sample bit-for-bit (no re-encode)", () => {
  const ts = expected("hls_ts.ts");
  const mp4 = remuxTsToMp4(ts);
  const info = parseTracks(mp4);
  const video = extractSamples(mp4, info.video.id);
  const audio = extractSamples(mp4, info.audio.id);

  // The fixture is 12s at 24 fps (288 frames) and 44.1 kHz AAC (518 frames).
  assert.equal(video.samples.length, 288);
  assert.equal(audio.samples.length, 518);

  // Every video sample is a sequence of length-prefixed NAL units; an IDR
  // keyframe must appear at the start.
  const firstVideo = video.samples[0];
  assert.equal(firstVideo.flags & 0x10000, 0, "the first video sample is a sync sample");
  assert.ok(firstVideo.data.length > 4);

  // The stream opens with an IDR slice (NAL type 5) inside its first sample
  // (or within the first few samples if an encoder opens with an AUD frame).
  let sawIdr = false;
  for (const s of video.samples.slice(0, 5)) {
    let p = 0;
    while (p + 4 <= s.data.length) {
      const len = (s.data[p] << 24) | (s.data[p + 1] << 16) | (s.data[p + 2] << 8) | s.data[p + 3];
      if (len <= 0 || p + 4 + len > s.data.length) break;
      const nalType = s.data[p + 4] & 0x1f;
      if (nalType === 5) sawIdr = true;
      p += 4 + len;
    }
  }
  assert.equal(sawIdr, true, "an IDR keyframe is present near the start");

  // Audio samples are raw AAC payloads: no ADTS sync word at the start.
  for (const s of audio.samples.slice(0, 10)) {
    assert.ok(s.data.length > 0);
    assert.equal(s.data[0] === 0xff && (s.data[1] & 0xf6) === 0xf0, false, "ADTS header stripped");
  }
  assert.ok(Math.abs(video.durationSec - audio.durationSec) < 0.3, "tracks have matching durations");
});

test("convertTsToMp4 rejects bytes that are not a transport stream", () => {
  assert.throws(() => convertTsToMp4(expected("direct.mp4")), /not an MPEG-TS stream/);
  assert.throws(() => convertTsToMp4(new Uint8Array(0)), /not an MPEG-TS stream/);
});

// ===========================================================================
// Fragmented MP4 -> plain MP4
// ===========================================================================

test("isFragmentedMp4 distinguishes fragmented and plain MP4 files", () => {
  assert.equal(isFragmentedMp4(expected("hls_fmp4.mp4")), true);
  assert.equal(isFragmentedMp4(expected("direct.mp4")), false);
  assert.equal(isFragmentedMp4(new Uint8Array(0)), false);
});

test("remuxMp4ToPlain turns the fragmented HLS fixture into a plain MP4", () => {
  const fmp4 = expected("hls_fmp4.mp4");
  const plain = remuxMp4ToPlain(fmp4);

  assert.equal(isFragmentedMp4(plain), false, "no moof boxes remain");
  const info = parseTracks(plain);
  assert.deepEqual(info.tracks.map((t) => t.type), ["vide", "soun"]);
  assert.equal(info.video.codec, "avc1");
  assert.equal(info.audio.codec, "mp4a");
  assert.ok(Math.abs(info.durationSec - 12) < 0.3, `duration ${info.durationSec}`);

  const verify = verifyOutput("mp4", plain);
  assert.equal(verify.ok, true, verify.reasons.join("; "));
  assert.ok(verify.boxes.includes("moov"));
  assert.ok(verify.boxes.includes("mdat"));
  assert.equal(verify.boxes.includes("moof"), false);

  // The coded samples are copied, not re-encoded: identical payload bytes.
  const before = parseTracks(fmp4);
  const vBefore = extractSamples(fmp4, before.video.id).samples;
  const vAfter = extractSamples(plain, info.video.id).samples;
  assert.deepEqual(
    vAfter.map((s) => Buffer.from(s.data).toString("base64")),
    vBefore.map((s) => Buffer.from(s.data).toString("base64")),
    "video samples survive the rewrite byte for byte"
  );
});

test("remuxMp4ToPlain rejects bytes with no MP4 tracks", () => {
  assert.throws(() => remuxMp4ToPlain(new Uint8Array(64)), /no MP4 tracks/);
});

// ===========================================================================
// Classification: a `.mp4` URL serving MPEG-TS
// ===========================================================================

test("classify treats video/mp2t as a transport stream even for a .mp4 URL", () => {
  const a = classify({ url: "https://cdn.test/video/main.mp4", contentType: "video/mp2t" });
  assert.equal(a.kind, "direct");
  assert.equal(a.ext, "ts");
  assert.equal(a.via, "mime");

  const b = classify({ url: "https://cdn.test/video/main.mp4", contentType: "video/MP2T; charset=utf-8" });
  assert.equal(b.ext, "ts");

  // An ordinary .mp4 with video/mp4 stays mp4.
  const c = classify({ url: "https://cdn.test/video/main.mp4", contentType: "video/mp4" });
  assert.equal(c.ext, "mp4");
});

// ===========================================================================
// SPS dimensions
// ===========================================================================

test("parseSpsSize reads the cropped dimensions of the fixture's SPS", () => {
  const seg = readBin(path.join(FX, "hls_ts", "v1", "seg0.ts"));
  let sps = null;
  for (let i = 0; i + 188 <= seg.length && !sps; i += 188) {
    let p = i + 4;
    if ((seg[i + 3] & 0x20) !== 0) p += 1 + seg[p];
    for (let j = p; j + 4 <= i + 188; j += 1) {
      if (seg[j] === 0 && seg[j + 1] === 0 && seg[j + 2] === 0 && seg[j + 3] === 1) {
        const type = seg[j + 4] & 0x1f;
        if (type === 7) {
          const end = Math.min(i + 188, j + 4 + 32);
          sps = seg.slice(j + 4, end);
          break;
        }
      }
    }
  }
  assert.ok(sps, "an SPS NAL was found in seg0.ts");
  const size = parseSpsSize(sps);
  assert.equal(size.width, 480);
  assert.equal(size.height, 270);
});

// ===========================================================================
// Container sniffing / verification-order regressions (VERIFY_FAILED: no moov)
// ===========================================================================

test("sniffContainer identifies real MP4, fMP4, TS, and a bare fMP4 fragment", () => {
  const direct = sniffContainer(expected("direct.mp4"));
  assert.equal(direct.kind, "mp4");
  assert.equal(direct.hasMoov, true);
  assert.equal(direct.hasMoof, false);

  const fmp4 = sniffContainer(expected("hls_fmp4.mp4"));
  assert.equal(fmp4.kind, "fmp4");
  assert.equal(fmp4.hasMoov, true);
  assert.equal(fmp4.hasMoof, true);

  const ts = sniffContainer(expected("hls_ts.ts"));
  assert.equal(ts.kind, "ts");

  const init = readBin(path.join(FX, "hls_fmp4", "v0", "init.mp4"));
  assert.equal(sniffContainer(init).kind, "mp4", "the EXT-X-MAP init alone is a moov-bearing MP4");

  const seg = readBin(path.join(FX, "hls_fmp4", "v0", "seg0.m4s"));
  const sn = sniffContainer(seg);
  assert.equal(sn.kind, "mp4-fragment");
  assert.equal(sn.hasMoov, false);
  assert.equal(sn.hasMoof, true);

  const html = new TextEncoder().encode("<!doctype html><html><body>403</body></html>");
  assert.equal(sniffContainer(html).kind, "html");
});

test("verifying a bare fMP4 segment as MP4 explains the missing moov and that it is a fragment", async () => {
  const seg = readBin(path.join(FX, "hls_fmp4", "v0", "seg0.m4s"));
  const v = await verifyOutputStream("mp4", seg.length, async (start, end) => seg.subarray(start, end));
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some((r) => /no moov box/.test(r)), v.reasons.join("; "));
  assert.ok(v.reasons.some((r) => /fragmented-MP4 segment/.test(r)), v.reasons.join("; "));
});

test("verifying a TS file declared as MP4 says it is MPEG-TS, not a cryptic moov failure", async () => {
  const ts = expected("hls_ts.ts");
  const v = await verifyOutputStream("mp4", ts.length, async (start, end) => ts.subarray(start, end));
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some((r) => /MPEG-TS, not MP4/.test(r)), v.reasons.join("; "));
});

test("verifying an fMP4 with its init passes (moov + moof is a valid complete fragmented MP4)", async () => {
  const fmp4 = expected("hls_fmp4.mp4");
  const v = await verifyOutputStream("mp4", fmp4.length, async (start, end) => fmp4.subarray(start, end));
  assert.equal(v.ok, true, v.reasons.join("; "));
});

test("isFragmentFilename flags init/seg/chunk/numeric names but not ordinary video names", () => {
  for (const u of [
    "https://cdn.test/hls_fmp4/v0/init.mp4",
    "https://cdn.test/hls_fmp4/v0/seg_001.mp4",
    "https://cdn.test/hls_fmp4/v0/chunk-00001.mp4",
    "https://cdn.test/hls_fmp4/v0/0001.mp4",
    "https://cdn.test/hls_fmp4/v0/fragment-2.mp4",
  ]) {
    assert.equal(isFragmentFilename(u), true, u);
  }
  for (const u of [
    "https://cdn.test/v/sample.mp4",
    "https://cdn.test/v/hls_fmp4/master.m3u8",
    "https://cdn.test/v/stream%22media%22",
  ]) {
    assert.equal(isFragmentFilename(u), false, u);
  }
});


// ===========================================================================
// Audio rendition playlists vs. full video playlists
// ===========================================================================

test("isAudioRenditionUrl recognises audio-only rendition paths but not full video playlists", () => {
  for (const u of [
    "https://video.twimg.com/amplify_video/2135133811646062592/pl/mp4a/128000/zrFwGIYUIXQqtKNp.m3u8",
    "https://cdn.test/hls_split/audio.m3u8",
    "https://cdn.test/x/audio/index.m3u8",
    "https://cdn.test/x/mp4a-128k.m3u8",
    "https://cdn.test/x/audio_128.m3u8",
  ]) {
    assert.equal(isAudioRenditionUrl(u), true, u);
  }
  for (const u of [
    "https://video.twimg.com/amplify_video/2135133811646062592/pl/hPSyfazlmc6ShHA2.m3u8",
    "https://cdn.test/hls_split/master.m3u8",
    "https://cdn.test/hls_split/video.m3u8",
    "https://cdn.test/x/sample.mp4",
    "https://cdn.test/x/audio-visual.m3u8",
  ]) {
    assert.equal(isAudioRenditionUrl(u), false, u);
  }
});

test("convertTsToMp4 refuses to produce an audio-only MP4 from a TS with an unsupported video codec", { skip: !fs.existsSync("/usr/bin/ffmpeg") && !fs.existsSync(process.env.HOME + "/.local/bin/ffmpeg") }, () => {
  // A HEVC+AAC transport stream: the remuxer cannot copy HEVC, so it must
  // refuse (keeping the .ts) instead of saving an audio-only MP4 that plays
  // "sound but no picture".
  const ff = fs.existsSync("/usr/bin/ffmpeg") ? "/usr/bin/ffmpeg" : process.env.HOME + "/.local/bin/ffmpeg";
  const tmp = path.join(requireTmpDir(), `magpie-hevc-${process.pid}.ts`);
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "1", "-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "32k", "-f", "mpegts", tmp];
  const r = spawnSync(ff, args, { encoding: "utf8" });
  if (r.status !== 0 || !fs.existsSync(tmp)) {
    fs.rmSync(tmp, { force: true });
    return; // encoder not available: nothing to test here
  }
  try {
    const bytes = readBin(tmp);
    assert.throws(() => convertTsToMp4(bytes), /unsupported TS video codec|no usable H.264/);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

function requireTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-test-"));
}

test("remuxMp4ToPlain refuses to drop a declared video track (no audio-only remux)", () => {
  // Zero the video track's trun sample counts in a copy of the real fMP4
  // fixture: extraction yields audio samples only, and the remuxer must refuse
  // instead of producing an audio-only plain MP4 ("sound but no picture").
  const fmp4 = expected("hls_fmp4.mp4");
  const info = parseTracks(fmp4);
  assert.ok(info.video && info.audio, "fixture has both tracks");
  const b = new Uint8Array(fmp4);
  // The fixture's first moof has traf id 1 (video) trun at 1569 and traf id 2
  // (audio) trun at 1841; locate dynamically so a regenerated fixture still works.
  let patched = 0;
  for (const moof of [...boxes(b, 0, b.length)].filter((x) => x.type === "moof")) {
    for (const traf of findBoxes(b, moof, "traf")) {
      const tfhd = findBoxes(b, traf, "tfhd")[0];
      if (!tfhd) continue;
      const tid = readU32(b, tfhd.bodyStart + 4);
      if (tid !== info.video.id) continue;
      for (const trun of findBoxes(b, traf, "trun")) {
        const dv = new DataView(b.buffer, b.byteOffset);
        dv.setUint32(trun.bodyStart + 4, 0); // sample_count = 0
        patched += 1;
      }
    }
  }
  assert.ok(patched > 0, "video trun boxes found and zeroed");
  assert.throws(() => remuxMp4ToPlain(b), /video track produced no samples/);
});
