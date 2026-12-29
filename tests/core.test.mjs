// ---------------------------------------------------------------------------
// Unit tests for the pure core: playlist parsing, variant selection, AES-128,
// structural verification, the job state machine and DRM classification.
//
// Run: node --test tests/core.test.mjs
// ---------------------------------------------------------------------------

import { test } from "node:test";
import { parseTracks } from "../core/mp4.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { parsePlaylist, parseAttributes, parseResolution } from "../core/hls.mjs";
import {
  classify, pickBestVariant, sortByQuality, hlsDrmReasons, dashDrmReasons, KIND,
  HLS_EXTENSIONS, DASH_EXTENSIONS, DIRECT_EXTENSIONS, AUDIO_EXTENSIONS,
  MEDIA_EXT_PATTERN, extensionRegex, classifyExt, isAudioOnlyExt, extOf,
} from "../core/classify.mjs";
import { segmentIv, decryptAes128 } from "../core/crypto.mjs";
import { makeFilename, sanitizeFilename, sanitizeSubfolder } from "../core/name.mjs";
import { checkTs, parseMp4Boxes, TS_PACKET_SIZE } from "../core/verify.mjs";
import {
  STATE, ERROR, createJob, transition, canTransition, fail,
  withProgress, errorCodeForStatus, isExpiredUrlError,
} from "../core/job.mjs";
import { backoffDelay, parseRetryAfter, classifyResponse, withRetry } from "../core/retry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FX = path.join(__dirname, "fixtures");

const read = (p) => fs.readFileSync(p, "utf8");
const readBin = (p) => new Uint8Array(fs.readFileSync(p));

// ===========================================================================
// Playlist parsing
// ===========================================================================

test("parseAttributes handles quoted values containing commas", () => {
  const a = parseAttributes('BANDWIDTH=520000,CODECS="avc1.42c01e,mp4a.40.2",RESOLUTION=480x270');
  assert.equal(a.BANDWIDTH, "520000");
  assert.equal(a.CODECS, "avc1.42c01e,mp4a.40.2");
  assert.equal(a.RESOLUTION, "480x270");
});

test("parseResolution parses WxH and rejects junk", () => {
  assert.deepEqual(parseResolution("1920x1080"), { width: 1920, height: 1080 });
  assert.deepEqual(parseResolution("640X360"), { width: 640, height: 360 });
  assert.equal(parseResolution("nope"), null);
  assert.equal(parseResolution(""), null);
});

test("master playlist: variants, and the highest BANDWIDTH is selected by default", () => {
  const text = read(path.join(FX, "hls_ts", "master.m3u8"));
  const base = "http://127.0.0.1:8099/hls_ts/master.m3u8";
  const m = parsePlaylist(text, base);

  assert.equal(m.type, "master");
  assert.equal(m.variants.length, 2);
  assert.equal(m.variants[0].bandwidth, 180000);
  assert.equal(m.variants[1].bandwidth, 520000);
  assert.equal(m.variants[1].width, 480);
  assert.equal(m.variants[1].height, 270);

  // Relative URIs resolve against the playlist, not the page.
  assert.equal(m.variants[1].uri, "http://127.0.0.1:8099/hls_ts/v1/index.m3u8");

  const best = pickBestVariant(m.variants);
  assert.equal(best.bandwidth, 520000, "default variant must be the highest bandwidth");
  assert.equal(best.uri, "http://127.0.0.1:8099/hls_ts/v1/index.m3u8");
});

test("variant selection: bandwidth wins, resolution breaks a bandwidth tie", () => {
  const variants = [
    { bandwidth: 1000, width: 1920, height: 1080, uri: "a" },
    { bandwidth: 2000, width: 640, height: 360, uri: "b" }, // higher bandwidth wins
    { bandwidth: 2000, width: 1280, height: 720, uri: "c" }, // tie -> larger resolution
  ];
  assert.equal(pickBestVariant(variants).uri, "c");
  assert.equal(pickBestVariant([]), null);
  assert.equal(pickBestVariant(null), null);
});

test("sortByQuality puts the list the panel shows in best-first order", () => {
  const variants = [
    { bandwidth: 180000, width: 240, height: 136, uri: "low" },
    { bandwidth: 520000, width: 480, height: 270, uri: "high" },
    { bandwidth: 520000, width: 480, height: 272, uri: "high-taller" },
  ];
  assert.deepEqual(
    sortByQuality(variants).map((v) => v.uri),
    ["high-taller", "high", "low"]
  );
  // Sorting for display must not reorder the caller's array.
  assert.deepEqual(variants.map((v) => v.uri), ["low", "high", "high-taller"]);
  assert.deepEqual(sortByQuality([]), []);
});

test("media playlist: segments, durations, ENDLIST and relative URI resolution", () => {
  const text = read(path.join(FX, "hls_ts", "v1", "index.m3u8"));
  const base = "http://127.0.0.1:8099/hls_ts/v1/index.m3u8";
  const m = parsePlaylist(text, base);

  assert.equal(m.type, "media");
  assert.equal(m.isLive, false);
  assert.equal(m.segments.length, 6);
  assert.equal(m.duration, 12);

  assert.equal(m.segments[0].uri, "http://127.0.0.1:8099/hls_ts/v1/seg0.ts");
  assert.equal(m.segments[0].index, 0);
  assert.equal(m.segments[0].sequence, 0);
  assert.equal(m.segments[5].sequence, 5);
  assert.equal(m.segments[0].duration, 2);
});

test("fMP4 playlist exposes the EXT-X-MAP init segment and each segment inherits it", () => {
  const m = parsePlaylist(
    read(path.join(FX, "hls_fmp4", "v0", "index.m3u8")),
    "http://127.0.0.1:8099/hls_fmp4/v0/index.m3u8"
  );
  assert.equal(m.segments.length, 6);
  assert.equal(m.segments[0].map, "http://127.0.0.1:8099/hls_fmp4/v0/init.mp4");
  // Inheritance: later segments must keep the same map even without a new tag.
  assert.equal(m.segments[5].map, m.segments[0].map);
});

test("live playlist (no EXT-X-ENDLIST) is flagged live", () => {
  const m = parsePlaylist(
    read(path.join(FX, "live", "master.m3u8")).length && read(path.join(FX, "live", "v0", "index.m3u8")),
    "http://127.0.0.1:8099/live/v0/index.m3u8"
  );
  assert.equal(m.isLive, true);
  assert.equal(m.segments.length, 6, "segments are still listed; the caller must refuse");
});

test("media playlist with ENDLIST is not live", () => {
  const m = parsePlaylist(read(path.join(FX, "hls_fmp4", "v0", "index.m3u8")), "http://x/y.m3u8");
  assert.equal(m.isLive, false);
});

test("AES KEY and IV attributes are parsed and inherited per segment", () => {
  const ivPlaylist = parsePlaylist(
    read(path.join(FX, "hls_aes", "v0", "index.m3u8")),
    "http://127.0.0.1:8099/hls_aes/v0/index.m3u8"
  );
  assert.equal(ivPlaylist.segments[0].key.method, "AES-128");
  assert.equal(ivPlaylist.segments[0].key.uri, "http://127.0.0.1:8099/hls_aes/v0/key.bin");
  assert.match(ivPlaylist.segments[0].key.iv, /^0x[0-9a-f]{32}$/);
  // Each segment carries its own IV in this fixture.
  assert.notEqual(ivPlaylist.segments[0].key.iv, ivPlaylist.segments[1].key.iv);

  const seqPlaylist = parsePlaylist(
    read(path.join(FX, "hls_seq", "v0", "index.m3u8")),
    "http://127.0.0.1:8099/hls_seq/v0/index.m3u8"
  );
  // No IV attribute -> all segments share the key with no explicit IV.
  for (const seg of seqPlaylist.segments) {
    assert.equal(seg.key.method, "AES-128");
    assert.equal(seg.key.iv, "");
  }
});

test("EXT-X-KEY with METHOD=NONE clears the active key", () => {
  const text = [
    "#EXTM3U", "#EXT-X-TARGETDURATION:2",
    '#EXT-X-KEY:METHOD=AES-128,URI="k.bin"',
    "#EXTINF:2,", "a.ts",
    "#EXT-X-KEY:METHOD=NONE",
    "#EXTINF:2,", "b.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const m = parsePlaylist(text, "http://h/p.m3u8");
  assert.equal(m.segments[0].key.method, "AES-128");
  assert.equal(m.segments[1].key, null);
});

// ===========================================================================
// AES-128
// ===========================================================================

test("IV from the IV= attribute is used verbatim (padded to 128 bits)", () => {
  const iv = segmentIv("0x0102030405060708090a0b0c0d0e0f10", 999);
  assert.equal(Buffer.from(iv).toString("hex"), "0102030405060708090a0b0c0d0e0f10");
});

test("IV falls back to the media sequence number as 128-bit big-endian", () => {
  assert.equal(Buffer.from(segmentIv("", 0)).toString("hex"), "00000000000000000000000000000000");
  assert.equal(Buffer.from(segmentIv("", 1)).toString("hex"), "00000000000000000000000000000001");
  assert.equal(Buffer.from(segmentIv("", 258)).toString("hex"), "00000000000000000000000000000102");
});

test("AES-128 round trip: IV-attribute fixture decrypts to the expected plaintext", async () => {
  const key = new Uint8Array(fs.readFileSync(path.join(FX, "hls_aes", "v0", "key.bin")));
  const m = parsePlaylist(
    read(path.join(FX, "hls_aes", "v0", "index.m3u8")),
    path.join(FX, "hls_aes", "v0", "index.m3u8").replace(/\\/g, "/")
  );

  const parts = [];
  for (const seg of m.segments) {
    const cipher = new Uint8Array(fs.readFileSync(path.join(FX, "hls_aes", "v0", `seg${seg.index}.ts`)));
    const iv = segmentIv(seg.key.iv, seg.sequence);
    parts.push(await decryptAes128(cipher, key, iv));
  }
  const joined = Buffer.concat(parts.map((p) => Buffer.from(p)));
  const expected = fs.readFileSync(path.join(FX, "expected", "hls_aes.ts"));
  assert.equal(joined.length, expected.length);
  assert.ok(joined.equals(expected), "decrypted concatenation must equal the expected TS byte for byte");
});

test("AES-128 round trip: sequence-number IVs decrypt to the expected plaintext", async () => {
  const key = new Uint8Array(fs.readFileSync(path.join(FX, "hls_seq", "v0", "key.bin")));
  const m = parsePlaylist(
    read(path.join(FX, "hls_seq", "v0", "index.m3u8")),
    path.join(FX, "hls_seq", "v0", "index.m3u8").replace(/\\/g, "/")
  );

  const parts = [];
  for (const seg of m.segments) {
    const cipher = new Uint8Array(fs.readFileSync(path.join(FX, "hls_seq", "v0", `seg${seg.index}.ts`)));
    assert.equal(seg.key.iv, "", "this fixture must exercise the sequence-IV path");
    parts.push(await decryptAes128(cipher, key, segmentIv("", seg.sequence)));
  }
  const joined = Buffer.concat(parts.map((p) => Buffer.from(p)));
  assert.ok(joined.equals(fs.readFileSync(path.join(FX, "expected", "hls_seq.ts"))));
});

test("decryptAes128 rejects wrong key size and non-block-aligned input", async () => {
  const key = new Uint8Array(16);
  const iv = new Uint8Array(16);
  await assert.rejects(() => decryptAes128(new Uint8Array(32), new Uint8Array(15), iv), /16 bytes/);
  await assert.rejects(() => decryptAes128(new Uint8Array(31), key, iv), /multiple of 16/);
});

// ===========================================================================
// Structural verification
// ===========================================================================

test("TS check accepts the fixture TS and rejects truncation", () => {
  const good = readBin(path.join(FX, "expected", "hls_ts.ts"));
  assert.equal(good.length % TS_PACKET_SIZE, 0);
  const ok = checkTs(good);
  assert.equal(ok.ok, true, ok.reasons.join("; "));

  // Truncate by 100 bytes: not packet-aligned and the tail shifts.
  const bad = good.slice(0, good.length - 100);
  const r = checkTs(bad);
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(" "), /not a multiple of 188/);
});

test("TS check rejects a stream with broken sync bytes", () => {
  const good = readBin(path.join(FX, "expected", "hls_ts.ts"));
  const corrupt = good.slice();
  corrupt[0] = 0x00; // kill the first sync byte
  const r = checkTs(corrupt);
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(" "), /0x47/);
});

test("MP4 check accepts the fMP4 output and requires a moov box", () => {
  const good = readBin(path.join(FX, "expected", "hls_fmp4.mp4"));
  const r = parseMp4Boxes(good);
  assert.equal(r.ok, true, r.reasons.join("; "));
  assert.equal(r.hasMoov, true);
  assert.ok(r.boxes.some((b) => b.type === "moov"));
  assert.ok(r.boxes.some((b) => b.type === "moof") || r.boxes.some((b) => b.type === "mdat"));
});

test("MP4 check accepts the direct MP4 and rejects a truncated one", () => {
  const good = readBin(path.join(FX, "expected", "direct.mp4"));
  assert.equal(parseMp4Boxes(good).ok, true);

  // Chop the tail: a box then claims more bytes than remain.
  const bad = good.slice(0, Math.floor(good.length * 0.6));
  const r = parseMp4Boxes(bad);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.length > 0);
});

test("MP4 check rejects bytes that are not ISO-BMFF at all", () => {
  const junk = new Uint8Array(1024).fill(0x41);
  const r = parseMp4Boxes(junk);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => /invalid size|truncated|moov/.test(x)), r.reasons.join("; "));
});

// ===========================================================================
// Job state machine
// ===========================================================================

test("job starts queued and walks the full happy path", () => {
  let j = createJob({ itemId: "i1", kind: "hls" });
  assert.equal(j.state, STATE.QUEUED);

  for (const s of [STATE.RESOLVING, STATE.DOWNLOADING, STATE.VERIFYING, STATE.FINALIZING, STATE.DONE]) {
    j = transition(j, s);
    assert.equal(j.state, s);
  }
  assert.equal(j.history.length, 6, "every transition is recorded");
});

test("illegal transitions are refused rather than stored", () => {
  const j = createJob({ itemId: "i1" });
  assert.equal(canTransition(STATE.QUEUED, STATE.DONE), false);
  assert.throws(() => transition(j, STATE.DONE), /illegal transition/);
  assert.equal(canTransition(STATE.DONE, STATE.DOWNLOADING), false);
});

test("a capture job may go straight from downloading to finalizing", () => {
  // A page-side capture (the on-page Record button) has no segment list to
  // verify, so it skips VERIFYING. Refusing `downloading -> finalizing` left such
  // a job stuck on `downloading` with its bytes on disk and no file saved.
  let j = createJob({ itemId: "c1", kind: "capture" });
  j = transition(j, STATE.RESOLVING);
  j = transition(j, STATE.DOWNLOADING);
  assert.equal(canTransition(STATE.DOWNLOADING, STATE.FINALIZING), true);
  j = transition(j, STATE.FINALIZING);
  j = transition(j, STATE.DONE);
  assert.equal(j.state, STATE.DONE);
});

test("interrupted jobs can resume from where they stopped", () => {
  let j = createJob({ itemId: "i1" });
  j = transition(j, STATE.RESOLVING);
  j = transition(j, STATE.DOWNLOADING);
  j = withProgress(j, { segmentsDone: 3, segmentsTotal: 6, bytesReceived: 1000 });
  j = transition(j, STATE.INTERRUPTED);

  assert.equal(j.state, STATE.INTERRUPTED);
  assert.equal(j.progress.segmentsDone, 3, "segment progress survives the interruption");
  assert.equal(j.progress.percent, 50);

  j = transition(j, STATE.DOWNLOADING);
  assert.equal(j.state, STATE.DOWNLOADING);
});

test("DRM and LIVE failures land in `unsupported`, everything else in `failed`", () => {
  const base = createJob({ itemId: "i1" });
  const drm = fail(base, ERROR.DRM, "SAMPLE-AES key");
  assert.equal(drm.state, STATE.UNSUPPORTED);
  assert.equal(drm.error.code, ERROR.DRM);

  const live = fail(base, ERROR.LIVE, "no ENDLIST");
  assert.equal(live.state, STATE.UNSUPPORTED);

  const notFound = fail(base, ERROR.HTTP_404, "gone");
  assert.equal(notFound.state, STATE.FAILED);
  assert.equal(notFound.error.code, ERROR.HTTP_404);
});

test("a failed job can be retried", () => {
  let j = fail(createJob({ itemId: "i1" }), ERROR.NETWORK, "blip");
  j = transition(j, STATE.QUEUED);
  assert.equal(j.state, STATE.QUEUED);
  assert.equal(canTransition(STATE.UNSUPPORTED, STATE.QUEUED), false, "unsupported is not retryable");
});

test("progress percent is derived and clamped", () => {
  const j = withProgress(createJob({ itemId: "i1" }), { segmentsDone: 2, segmentsTotal: 8 });
  assert.equal(j.progress.percent, 25);
  const over = withProgress(j, { segmentsDone: 99, segmentsTotal: 8 });
  assert.equal(over.progress.percent, 100);
});

test("HTTP statuses map onto the documented error codes", () => {
  assert.equal(errorCodeForStatus(403), ERROR.HTTP_403);
  assert.equal(errorCodeForStatus(401), ERROR.HTTP_403);
  assert.equal(errorCodeForStatus(404), ERROR.HTTP_404);
  assert.equal(errorCodeForStatus(410), ERROR.HTTP_404);
  assert.equal(errorCodeForStatus(429), ERROR.HTTP_429);
  assert.equal(errorCodeForStatus(503), ERROR.HTTP_500);
});

test("expired signed URLs are recognised as re-detectable", () => {
  assert.equal(isExpiredUrlError(ERROR.HTTP_403), true);
  assert.equal(isExpiredUrlError(ERROR.HTTP_404), true);
  assert.equal(isExpiredUrlError(ERROR.TIMEOUT), false);
});

// ===========================================================================
// Retry policy
// ===========================================================================

test("backoff grows exponentially and is capped", () => {
  const opts = { baseDelayMs: 500, maxDelayMs: 20000 };
  const hi = () => 0.999999;
  assert.ok(backoffDelay(1, opts, hi) <= 500);
  assert.ok(backoffDelay(2, opts, hi) <= 1000);
  assert.ok(backoffDelay(3, opts, hi) <= 2000);
  assert.ok(backoffDelay(10, opts, hi) <= 20000, "capped at maxDelayMs");
});

test("backoff is jittered so parallel workers do not synchronise", () => {
  const opts = { baseDelayMs: 1000, maxDelayMs: 20000 };
  // With full jitter the same attempt can yield different delays.
  const a = new Set();
  for (let i = 1; i <= 50; i++) a.add(backoffDelay(4, opts, Math.random));
  assert.ok(a.size > 10, `expected jittered values, got ${a.size} distinct`);
});

test("Retry-After parses delta-seconds and HTTP dates", () => {
  assert.equal(parseRetryAfter("5"), 5000);
  assert.equal(parseRetryAfter("0"), 0);
  const now = Date.parse("2026-10-18T00:00:00Z");
  assert.equal(parseRetryAfter("Sun, 18 Oct 2026 00:00:10 GMT", now), 10000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter("garbage"), null);
});

test("429 and 503 are retried, honouring Retry-After; 404 is not retried", () => {
  assert.deepEqual(classifyResponse(429, { "retry-after": "2" }), { retry: true, afterMs: 2000 });
  assert.deepEqual(classifyResponse(503, { "retry-after": "1" }), { retry: true, afterMs: 1000 });
  assert.equal(classifyResponse(500, {}).retry, true);
  assert.equal(classifyResponse(404, {}).retry, false);
  assert.equal(classifyResponse(200, {}).retry, false);
});

test("withRetry retries a transient failure then succeeds", async () => {
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls++;
      if (calls < 3) {
        const e = new Error("boom");
        e.retryable = true;
        throw e;
      }
      return "ok";
    },
    { maxRetries: 4, sleep: async () => {}, random: () => 0.5 }
  );
  assert.equal(result, "ok");
  assert.equal(calls, 3);
});

test("withRetry gives up after maxRetries", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          calls++;
          const e = new Error("always");
          e.retryable = true;
          throw e;
        },
        { maxRetries: 4, sleep: async () => {}, random: () => 0.5 }
      ),
    /always/
  );
  assert.equal(calls, 5, "1 attempt + 4 retries");
});

test("withRetry does not retry a non-retryable error", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          calls++;
          const e = new Error("nope");
          e.retryable = false;
          throw e;
        },
        { maxRetries: 4, sleep: async () => {}, random: () => 0.5 }
      ),
    /nope/
  );
  assert.equal(calls, 1);
});

test("withRetry honours an explicit retryAfterMs over computed backoff", async () => {
  const delays = [];
  await assert.rejects(() =>
    withRetry(
      async () => {
        const e = new Error("rate limited");
        e.retryable = true;
        e.retryAfterMs = 4321;
        throw e;
      },
      { maxRetries: 1, sleep: async (ms) => delays.push(ms), random: () => 0.5 }
    )
  );
  assert.deepEqual(delays, [4321]);
});

// ===========================================================================
// Classification and DRM
// ===========================================================================

test("classify maps URLs and Content-Types onto kinds", () => {
  assert.equal(classify({ url: "http://x/a.m3u8" }).kind, KIND.HLS);
  assert.equal(classify({ url: "http://x/v/master.m3u8?token=1" }).kind, KIND.HLS);
  assert.equal(classify({ url: "http://x/a.mpd" }).kind, KIND.DASH);
  assert.equal(classify({ url: "http://x/a.mp4" }).kind, KIND.DIRECT);
  assert.equal(classify({ url: "http://x/seg.m4s" }).kind, KIND.DIRECT);
  assert.equal(classify({ url: "http://x/seg.ts" }).kind, KIND.DIRECT);
  assert.equal(classify({ url: "http://x/seg.webm" }).kind, KIND.DIRECT);
  assert.equal(classify({ url: "http://x/seg.mkv" }).kind, KIND.DIRECT);

  // Content-Type wins when the URL has no useful extension.
  assert.equal(classify({ url: "http://x/stream", contentType: "application/vnd.apple.mpegurl" }).kind, KIND.HLS);
  assert.equal(classify({ url: "http://x/stream", contentType: "application/x-mpegURL; charset=utf-8" }).kind, KIND.HLS);
  assert.equal(classify({ url: "http://x/stream", contentType: "application/dash+xml" }).kind, KIND.DASH);
  assert.equal(classify({ url: "http://x/stream", contentType: "video/mp4" }).kind, KIND.DIRECT);
  assert.equal(classify({ url: "http://x/stream", contentType: "video/webm" }).kind, KIND.DIRECT);
  assert.equal(classify({ url: "http://x/stream", contentType: "video/mp2t" }).kind, KIND.DIRECT);

  assert.equal(classify({ url: "http://x/page.html" }).kind, KIND.UNRESOLVED);
  assert.equal(classify({}).kind, KIND.UNRESOLVED);
});

test("DRM classification: SAMPLE-AES and non-identity KEYFORMAT are refused with a reason", () => {
  const drm = parsePlaylist(
    read(path.join(FX, "drm", "v0", "index.m3u8")),
    "http://127.0.0.1:8099/drm/v0/index.m3u8"
  );
  const reasons = hlsDrmReasons(drm);
  assert.ok(reasons.length >= 2, `expected both SAMPLE-AES and KEYFORMAT reasons, got ${reasons}`);
  assert.ok(reasons.some((r) => /SAMPLE-AES/.test(r)));
  assert.ok(reasons.some((r) => /KEYFORMAT/.test(r)));
});

test("DRM classification: plain AES-128 identity keys are NOT DRM", () => {
  const m = parsePlaylist(read(path.join(FX, "hls_aes", "v0", "index.m3u8")), "http://x/y.m3u8");
  assert.deepEqual(hlsDrmReasons(m), []);
});

test("DRM classification: DASH ContentProtection is refused", () => {
  const reasons = dashDrmReasons(read(path.join(FX, "drm_dash", "stream.mpd")));
  assert.ok(reasons.length >= 1);
  assert.ok(reasons.some((r) => /ContentProtection/.test(r)));

  assert.deepEqual(dashDrmReasons(read(path.join(FX, "dash", "stream.mpd"))), []);
});

// ===========================================================================
// One extension list, three files
// ===========================================================================

test("the canonical extension list is the only list, and every derived regex agrees", () => {
  assert.deepEqual([...HLS_EXTENSIONS], ["m3u8"]);
  assert.deepEqual([...DASH_EXTENSIONS], ["mpd"]);
  // core/engine.mjs guessDirectFormat() already saves a .flac, so a URL the
  // engine understands must not be filtered out before it reaches the engine.
  assert.ok(DIRECT_EXTENSIONS.includes("flac"));

  const all = [...HLS_EXTENSIONS, ...DASH_EXTENSIONS, ...DIRECT_EXTENSIONS];
  assert.equal(new Set(all).size, all.length, "duplicate extension in the canonical list");

  const parts = MEDIA_EXT_PATTERN.replace(/^\(\?:/, "").replace(/\)$/, "").split("|");
  assert.deepEqual(new Set(parts), new Set(all), "the pattern must contain exactly the canonical list");
  assert.deepEqual(parts, [...parts].sort((a, b) => b.length - a.length), "longest-first, so no extension is shadowed");
});

test("extensionRegex ends at a boundary: query, fragment or the end of the URL", () => {
  const re = extensionRegex();
  for (const ext of [...HLS_EXTENSIONS, ...DASH_EXTENSIONS, ...DIRECT_EXTENSIONS]) {
    assert.ok(re.test(`http://x/a.${ext}`), ext);
    assert.ok(re.test(`http://x/a.${ext}?t=1`), `${ext} + query`);
    assert.ok(re.test(`http://x/a.${ext}#t=1`), `${ext} + fragment`);
    assert.ok(re.test(`http://x/a.${ext}?`), `${ext} + empty query`);
    assert.ok(re.test(`http://x/A.${ext.toUpperCase()}`), `${ext} uppercase`);
    assert.equal(re.test(`http://x/a.${ext}x`), false, `.${ext}x must not match`);
    assert.equal(re.test(`http://x/a${ext}`), false, `.${ext} needs its dot`);
    assert.equal(re.test(`http://x/a.${ext}/seg`), false, `.${ext} followed by a path segment is not a media file`);
  }
  assert.equal(re.test("http://x/page.html"), false);
});

test("extension and URL classification agree for every canonical extension", () => {
  const groups = [
    [HLS_EXTENSIONS, KIND.HLS],
    [DASH_EXTENSIONS, KIND.DASH],
    [DIRECT_EXTENSIONS, KIND.DIRECT],
  ];
  for (const [exts, kind] of groups) {
    for (const ext of exts) {
      assert.equal(classifyExt(ext), kind, `classifyExt(${ext})`);
      assert.equal(classifyExt(`.${ext.toUpperCase()}`), kind, `classifyExt(.${ext.toUpperCase()})`);
      assert.equal(classify({ url: `https://cdn.test/v/clip.${ext}` }).kind, kind, `URL .${ext}`);
      assert.equal(classify({ url: `https://cdn.test/v/clip.${ext}?token=a#t` }).kind, kind, `URL .${ext} + query/fragment`);
      assert.equal(extOf(`https://cdn.test/v/clip.${ext}?token=a`), ext, `extOf .${ext}`);
    }
  }
  assert.equal(classifyExt("html"), KIND.UNRESOLVED);
  assert.equal(classifyExt(""), KIND.UNRESOLVED);
  assert.equal(extOf("https://cdn.test/v/no-extension?x=.mp4"), "", "a query string is not a path");

  for (const ext of AUDIO_EXTENSIONS) {
    assert.ok(DIRECT_EXTENSIONS.includes(ext), `${ext} must be in the direct list too`);
    assert.ok(isAudioOnlyExt(ext), ext);
    assert.ok(isAudioOnlyExt(`.${ext.toUpperCase()}`), ext);
  }
  for (const ext of DIRECT_EXTENSIONS) {
    assert.equal(isAudioOnlyExt(ext), AUDIO_EXTENSIONS.includes(ext), `isAudioOnlyExt(${ext})`);
  }
});

/** Pull the string literals out of `const NAME = [ ... ];` (also `= new Set([...])`). */
function sourceArray(file, name) {
  const src = read(path.join(__dirname, "..", file));
  const m = new RegExp(`const ${name} = (?:new Set\\()?\\[([^\\]]*)\\]`).exec(src);
  assert.ok(m, `${name} was not found in ${file}`);
  return [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
}

test("the literal copies in content/detect.js cannot drift from the canonical list", () => {
  // content/detect.js is a classic script: it cannot import core/classify.mjs,
  // so it carries a literal copy for the passes that run before the service
  // worker's reply arrives. That duplication is only safe while it is checked.
  assert.deepEqual(sourceArray("content/detect.js", "LOCAL_HLS_EXT"), [...HLS_EXTENSIONS]);
  assert.deepEqual(sourceArray("content/detect.js", "LOCAL_DASH_EXT"), [...DASH_EXTENSIONS]);
  assert.deepEqual(sourceArray("content/detect.js", "LOCAL_DIRECT_EXT"), [...DIRECT_EXTENSIONS]);
  assert.deepEqual(sourceArray("content/detect.js", "AUDIO_EXTS"), [...AUDIO_EXTENSIONS]);

  const detect = read(path.join(__dirname, "..", "content", "detect.js"));
  const built = 'MEDIA_EXT_RE = new RegExp(`\\\\.(?:${mediaSrc})(?:[?#]|$)`, "i")';
  assert.ok(detect.includes(built), "MEDIA_EXT_RE must be built from one extension source");
  assert.equal(/MEDIA_EXT_RE\s*=\s*\//.test(detect), false, "a hand-written media regex crept back in");
  assert.ok(detect.includes("buildRegexes(r.hls, r.dash, r.direct)"), "the content script must adopt the SW's list");
});

test("background.js derives its observation filter from the canonical pattern", () => {
  const bg = read(path.join(__dirname, "..", "background.js"));
  assert.match(bg, /import \{[^}]*\bMEDIA_EXT_PATTERN\b[^}]*\} from "\.\/core\/classify\.mjs"/);

  const tracked = /const TRACKED_EXT = ([^;]+);/.exec(bg);
  assert.ok(tracked, "TRACKED_EXT is gone from background.js");
  assert.ok(tracked[1].includes("MEDIA_EXT_PATTERN"), `TRACKED_EXT must come from the shared pattern, got: ${tracked[1]}`);
  // The narrow hand-written alternation that used to live here must not return.
  assert.equal(/\bm3u8\b\s*\||\|\s*mpd\b/.test(bg), false, "a literal extension list crept back into background.js");
  // ...and the same pattern is what the SW hands to the content script.
  assert.match(bg, /case "MEDIA_EXTENSIONS": \{/);
});

// ===========================================================================
// background.js under a chrome stub
//
// background.js exports nothing and binds its chrome.* listeners at module top
// level, so the only way to exercise the real handlers under `node --test` is
// to provide the API surface it uses before importing it. The stub is minimal
// on purpose: in-memory storage, listener registration that keeps callbacks,
// and answers for the two probes the service worker sends to the offscreen
// document. Every assertion below drives real code in the shipped file.
// ===========================================================================

function makeChromeStub() {
  const local = new Map();
  const session = new Map();
  const areaStore = (map) => ({
    async get(keys) {
      if (keys == null) return Object.fromEntries(map);
      const out = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) if (map.has(k)) out[k] = map.get(k);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) map.set(k, JSON.parse(JSON.stringify(v)));
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) map.delete(k);
    },
  });
  const event = () => {
    const listeners = [];
    return { listeners, addListener: (fn) => listeners.push(fn), fire: (...a) => listeners.map((f) => f(...a)) };
  };

  const events = {
    message: event(),
    beforeRequest: event(),
    responseStarted: event(),
    errorOccurred: event(),
    completed: event(),
    tabRemoved: event(),
    tabUpdated: event(),
    installed: event(),
    startup: event(),
    downloadChanged: event(),
    menuClicked: event(),
  };
  const sent = [];

  return {
    local,
    session,
    events,
    sent,
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://np-test/${p}`,
        onMessage: events.message,
        onInstalled: events.installed,
        onStartup: events.startup,
        async sendMessage(msg) {
          sent.push(msg);
          if (msg && msg.type === "OFFSCREEN_ACTIVE_JOBS") return { ok: true, jobs: [] };
          if (msg && msg.type === "OFFSCREEN_PING") return { ok: true };
          return { ok: true };
        },
      },
      storage: { local: areaStore(local), session: areaStore(session) },
      webRequest: {
        onBeforeRequest: events.beforeRequest,
        onResponseStarted: events.responseStarted,
        onErrorOccurred: events.errorOccurred,
        onCompleted: events.completed,
      },
      tabs: {
        onRemoved: events.tabRemoved,
        onUpdated: events.tabUpdated,
        async sendMessage() {
          return { ok: true };
        },
      },
      downloads: {
        onChanged: events.downloadChanged,
        async search() {
          return [];
        },
        async download() {
          return 1;
        },
      },
      declarativeNetRequest: {
        async updateSessionRules() {},
      },
      contextMenus: {
        removeAll(cb) {
          if (cb) cb();
        },
        create() {},
        onClicked: events.menuClicked,
      },
      sidePanel: { async setPanelBehavior() {}, async open() {} },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      scripting: { async executeScript() { return []; } },
      offscreen: { async createDocument() {} },
    },
  };
}

const bgStub = makeChromeStub();
globalThis.chrome = bgStub.chrome;
await import("../background.js");

/** Send one message through background.js's real onMessage listener. */
function bgMessage(msg, sender = { tab: { id: 1 }, frameId: 0 }) {
  return new Promise((resolve, reject) => {
    const listeners = bgStub.events.message.listeners;
    if (!listeners.length) {
      reject(new Error("background.js registered no onMessage listener"));
      return;
    }
    const timer = setTimeout(() => reject(new Error(`background.js never answered ${msg.type}`)), 3000);
    const done = (r) => {
      clearTimeout(timer);
      resolve(r);
    };
    try {
      for (const fn of listeners) fn(msg, sender, done);
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
}

const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const jobsIn = async () => (await bgStub.chrome.storage.local.get("jobs")).jobs || {};
const scanIn = async (tabId) =>
  (await bgStub.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`] || { items: [] };

/** Play one network request through the real webRequest listeners. */
let reqSeq = 0;
function observe(tabId, url, { contentType = "", type = "other" } = {}) {
  const requestId = `req-${++reqSeq}`;
  bgStub.events.beforeRequest.fire({ tabId, frameId: 0, requestId, url, type });
  bgStub.events.responseStarted.fire({
    tabId,
    frameId: 0,
    requestId,
    url,
    responseHeaders: contentType ? [{ name: "content-type", value: contentType }] : [],
  });
}

test("background.js answers MEDIA_EXTENSIONS with the canonical lists", async () => {
  const r = await bgMessage({ type: "MEDIA_EXTENSIONS" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.hls, [...HLS_EXTENSIONS]);
  assert.deepEqual(r.dash, [...DASH_EXTENSIONS]);
  assert.deepEqual(r.direct, [...DIRECT_EXTENSIONS]);
});

test("the network filter accepts every URL the classifier can classify", async () => {
  // The old filter knew five extensions; the classifier knew twenty-one. This
  // test is the task: for every URL, "is it tracked" must equal "can it be
  // classified". A miss here is a media file the extension silently ignores.
  const tabId = 21;
  const cases = [
    "https://cdn.test/w/one.mp4",
    "https://cdn.test/w/two.m4v",
    "https://cdn.test/w/three.webm",
    "https://cdn.test/w/four.mkv",
    "https://cdn.test/w/five.mov",
    "https://cdn.test/solo/standalone-six.ts",
    "https://cdn.test/solo/standalone-seven.m4s",
    "https://cdn.test/w/eight.ogv",
    "https://cdn.test/w/nine.flv",
    "https://cdn.test/w/ten.3gp",
    "https://cdn.test/w/song1.mp3",
    "https://cdn.test/w/song2.m4a",
    "https://cdn.test/w/song3.aac",
    "https://cdn.test/w/song4.ogg",
    "https://cdn.test/w/song5.oga",
    "https://cdn.test/w/song6.opus",
    "https://cdn.test/w/song7.wav",
    "https://cdn.test/w/song8.flac",
    "https://cdn.test/w/master11.m3u8",
    "https://cdn.test/w/master12.m3u8?token=abc",
    "https://cdn.test/w/stream13.mpd",
    "https://cdn.test/w/UPPER14.MP4",
    "https://cdn.test/w/clip15.mp4#t=10",
    "https://cdn.test/w/clip16.mp4?",
    "https://cdn.test/w/page17.html",
    "https://cdn.test/w/clip18.mp4x",
    "https://cdn.test/w/clip19.m3u8x",
    "https://cdn.test/w/clip20.mp4/seg",
    "https://cdn.test/w/noext21",
  ];

  for (const url of cases) {
    const expected = classify({ url }).kind !== KIND.UNRESOLVED;
    observe(tabId, url);
    // addDetected() is a chain of awaits with no timers in it, so one task
    // boundary is enough for the write to have landed.
    await settle(15);
    const found = (await scanIn(tabId)).items.some((i) => i.url === url);
    assert.equal(found, expected, `${url} (classifier says ${classify({ url }).kind})`);
  }

  // What was tracked must also be classified correctly, not merely present.
  const { items } = await scanIn(tabId);
  const kindOf = (name) => (items.find((i) => i.url.includes(name)) || {}).kind;
  assert.equal(kindOf("master11.m3u8"), KIND.HLS);
  assert.equal(kindOf("stream13.mpd"), KIND.DASH);
  assert.equal(kindOf("song8.flac"), KIND.DIRECT);
  assert.equal(kindOf("standalone-six.ts"), KIND.DIRECT);
  assert.equal(kindOf("standalone-seven.m4s"), KIND.DIRECT);

  // An extension-less URL is still picked up when the request type or the
  // response header says it is media: the filter is a filter, not the truth.
  const mediaUrl = "https://cdn.test/w/segment22";
  observe(tabId, mediaUrl, { contentType: "video/mp4", type: "media" });
  await settle(15);
  assert.ok(
    (await scanIn(tabId)).items.some((i) => i.url === mediaUrl),
    "a media-typed request without an extension must still be tracked"
  );
  assert.equal((await scanIn(tabId)).items.find((i) => i.url === mediaUrl).kind, KIND.DIRECT);
});

test("a segment under a playlist's sub-directory never becomes its own row", async () => {
  // Regression: `/hls_ts/v0/seg0.ts` sits one level below `/hls_ts/master.m3u8`.
  // Comparing only the exact directory let live playback requests for segments
  // create phantom "video" rows (and parked rows on the unavailable shelf).
  const tabId = 221;
  observe(tabId, "https://cdn.test/clip/master.m3u8", { contentType: "application/vnd.apple.mpegurl", type: "other" });
  await settle(15);
  assert.ok((await scanIn(tabId)).items.some((i) => i.url.endsWith("/clip/master.m3u8")));

  // The nested segment arrives later (hls.js fetching it while playing).
  observe(tabId, "https://cdn.test/clip/v0/seg0.ts", { contentType: "video/mp2t", type: "other" });
  await settle(15);
  const items = (await scanIn(tabId)).items;
  assert.equal(items.some((i) => i.url.endsWith("/clip/v0/seg0.ts")), false, "the segment is not a row");

  // A standalone .ts with no playlist sibling in its directory or parent is still a row.
  observe(tabId, "https://other.test/standalone/clip.ts", { contentType: "video/mp2t", type: "other" });
  await settle(15);
  assert.ok((await scanIn(tabId)).items.some((i) => i.url === "https://other.test/standalone/clip.ts"));
});

test("live recording caps round-trip through the settings", async () => {
  const defaults = await bgMessage({ type: "GET_SETTINGS" });
  assert.equal(defaults.liveMaxSec, 0, "0 means unlimited");
  assert.equal(defaults.liveMaxBytes, 0, "0 means unlimited");
  assert.equal(defaults.pollIntervalMs, 0, "0 means the engine default");

  const saved = await bgMessage({
    type: "SET_SETTINGS",
    settings: { liveMaxSec: 600, liveMaxBytes: 4096, pollIntervalMs: 300 },
  });
  assert.equal(saved.liveMaxSec, 600);
  const reread = await bgMessage({ type: "GET_SETTINGS" });
  assert.equal(reread.liveMaxSec, 600);
  assert.equal(reread.liveMaxBytes, 4096);
  assert.equal(reread.pollIntervalMs, 300);
  assert.equal(reread.subfolder, defaults.subfolder, "unrelated settings survive the round trip");
});

test("START_JOB: mode decides the kind, and only HLS may be recorded live", async () => {
  const hls = {
    id: "it_live",
    kind: "hls",
    url: "https://cdn.test/v/live.m3u8",
    pageUrl: "https://page.test/w",
    title: "Live",
  };

  const live = await bgMessage({ type: "START_JOB", tabId: 3, item: hls, mode: "live" });
  assert.equal(live.ok, true);
  assert.equal(live.job.kind, "live");
  // The caps are copied onto the job, handed to the offscreen document, and
  // persisted — the persisted record is what a restarted worker reads back.
  assert.equal(live.job.liveMaxSec, 600);
  assert.equal(live.job.liveMaxBytes, 4096);
  assert.equal(live.job.pollIntervalMs, 300);

  const start = bgStub.sent.filter((m) => m.type === "OFFSCREEN_START_JOB" && m.job.id === live.job.id).pop();
  assert.ok(start, "the job was never handed to the offscreen document");
  assert.equal(start.job.kind, "live");
  assert.equal(start.job.liveMaxSec, 600);
  assert.equal(start.job.liveMaxBytes, 4096);
  assert.equal(start.job.pollIntervalMs, 300);

  const persisted = (await jobsIn())[live.job.id];
  assert.equal(persisted.kind, "live");
  assert.equal(persisted.liveMaxSec, 600);
  assert.equal(persisted.liveMaxBytes, 4096);
  assert.equal(persisted.pollIntervalMs, 300);

  // No mode (what the panel sends today), an unknown mode and a case-mismatched
  // mode all keep the item's own kind: `live` is opt-in, never a default.
  for (const mode of [undefined, null, "", "vod", "LIVE", "Live "]) {
    const r = await bgMessage({ type: "START_JOB", tabId: 3, item: { ...hls, id: `it_mode_${String(mode)}` }, mode });
    assert.equal(r.ok, true, `mode=${String(mode)}`);
    assert.equal(r.job.kind, "hls", `mode=${String(mode)} must not change the kind`);
    assert.equal(r.job.liveMaxSec, 600, "the caps are settings, not live-only fields");
  }

  // Recording a non-HLS stream is refused before anything is created.
  const jobsBefore = Object.keys(await jobsIn()).length;
  const dash = await bgMessage({
    type: "START_JOB",
    tabId: 4,
    item: { id: "it_dash", kind: "dash", url: "https://cdn.test/v/stream.mpd", pageUrl: "https://page.test/w" },
    mode: "live",
  });
  assert.deepEqual(dash, {
    ok: false,
    error: "ضبط زنده برای DASH پشتیبانی نمیشود؛ فقط پخش زندهٔ HLS قابل ضبط است.",
  });

  const direct = await bgMessage({
    type: "START_JOB",
    tabId: 4,
    item: { id: "it_direct", kind: "direct", url: "https://cdn.test/v/clip.mp4", pageUrl: "https://page.test/w" },
    mode: "live",
  });
  assert.equal(direct.ok, false);
  assert.match(direct.error, /پخش زنده نیست/);

  assert.equal(Object.keys(await jobsIn()).length, jobsBefore, "a refused recording must not create a job");
});

test("a live recording cannot be resumed", async () => {
  const started = await bgMessage({
    type: "START_JOB",
    tabId: 5,
    item: { id: "it_res", kind: "hls", url: "https://cdn.test/v/res.m3u8", pageUrl: "https://page.test/w" },
    mode: "live",
  });
  const id = started.job.id;
  const before = (await jobsIn())[id];
  const sendsBefore = bgStub.sent.filter((m) => m.type === "OFFSCREEN_START_JOB" && m.job.id === id).length;

  const r = await bgMessage({ type: "RESUME_JOB", jobId: id });
  assert.equal(r.ok, false);
  assert.equal(r.error, "ضبط زنده قابل ادامه نیست؛ یک ضبط تازه آغاز کنید.");

  const after = (await jobsIn())[id];
  assert.equal(after.state, before.state, "a refused resume must not move the job");
  assert.equal(
    bgStub.sent.filter((m) => m.type === "OFFSCREEN_START_JOB" && m.job.id === id).length,
    sendsBefore,
    "a refused resume must not restart the recording over its own file"
  );
});

test("live progress is persisted; a VOD progress does not invent live fields", async () => {
  const liveJob = await bgMessage({
    type: "START_JOB",
    tabId: 11,
    item: { id: "it_prog_live", kind: "hls", url: "https://cdn.test/v/prog1.m3u8", pageUrl: "https://page.test/w" },
    mode: "live",
  });
  await bgMessage(
    {
      type: "JOB_PROGRESS",
      jobId: liveJob.job.id,
      segmentsDone: 3,
      segmentsTotal: 0,
      bytes: 2048,
      live: true,
      recordedSec: 41.5,
      stopReason: "maxDuration",
      mergeSkipped: 0,
      mergeFailed: 2,
    },
    {}
  );
  const live = (await jobsIn())[liveJob.job.id];
  assert.equal(live.kind, "live");
  assert.equal(live.live, true);
  assert.equal(live.recordedSec, 41.5);
  assert.equal(live.stopReason, "maxDuration");
  assert.equal(live.mergeSkipped, 0);
  assert.equal(live.mergeFailed, 2);
  assert.equal(live.progress.segmentsDone, 3);
  assert.equal(live.progress.bytesReceived, 2048);

  // A number is the only thing the panel can render.
  await bgMessage({ type: "JOB_PROGRESS", jobId: liveJob.job.id, recordedSec: "nope" }, {});
  assert.equal((await jobsIn())[liveJob.job.id].recordedSec, 41.5);

  const vodJob = await bgMessage({
    type: "START_JOB",
    tabId: 12,
    item: { id: "it_prog_vod", kind: "hls", url: "https://cdn.test/v/prog2.m3u8", pageUrl: "https://page.test/w" },
  });
  await bgMessage({ type: "JOB_PROGRESS", jobId: vodJob.job.id, segmentsDone: 1, segmentsTotal: 9, bytes: 10 }, {});
  const vod = (await jobsIn())[vodJob.job.id];
  assert.equal(vod.kind, "hls");
  assert.equal(vod.live, undefined, "a download must not be reported as a recording");
  assert.equal(vod.recordedSec, undefined);
  assert.equal(vod.stopReason, undefined);
  assert.equal(vod.mergeSkipped, undefined, "the HLS merge counters belong to the HLS job only");
  assert.equal(vod.progress.segmentsTotal, 9);
});

test("a finished download is named with its extension exactly once", () => {
  // The bug this guards: the title of a direct file already ends in its own
  // extension, so the saved name came out as `clip.mp4.mp4`.
  assert.equal(makeFilename("clip.mp4", "mp4"), "clip.mp4");
  assert.equal(makeFilename("clip.MP4", "mp4"), "clip.mp4");
  // A playlist is not a transport stream, whatever its segments turn out to be.
  assert.equal(makeFilename("master.m3u8", "ts"), "master.m3u8.ts");
  assert.equal(makeFilename("master.m3u8", "mp4"), "master.m3u8.mp4");
  // `hls_fmp4` ends in "mp4" but not in ".mp4", so nothing is stripped.
  assert.equal(makeFilename("hls_fmp4", "mp4"), "hls_fmp4.mp4");
  assert.equal(makeFilename("", "mp4"), "video.mp4");
  assert.equal(makeFilename("   ", "ts"), "video.ts");
  // A name that is nothing but the extension must not become a dotfile.
  assert.equal(makeFilename(".mp4", "mp4"), "video.mp4");
});

test("an unreachable URL is marked gone and sinks below the live rows", async () => {
  const tabId = 41;
  observe(tabId, "https://cdn.test/v/gone1.mp4", { contentType: "video/mp4" });
  observe(tabId, "https://cdn.test/v/live1.mp4", { contentType: "video/mp4" });
  await settle(15);

  // A 404 on the first URL is the network proving it dead.
  bgStub.events.completed.fire({
    tabId,
    frameId: 0,
    requestId: "miss-1",
    url: "https://cdn.test/v/gone1.mp4",
    statusCode: 404,
    type: "other",
    responseHeaders: [],
  });
  await settle(15);

  const items = (await scanIn(tabId)).items;
  const gone = items.find((i) => i.url.endsWith("gone1.mp4"));
  const live = items.find((i) => i.url.endsWith("live1.mp4"));
  assert.equal(gone.status, "gone", "a 404 must mark the row gone");
  assert.match(gone.note, /404/);
  assert.equal(live.status, "ready", "an unrelated row must not be marked");

  // Seeing it serve again clears the verdict (a signed URL came back to life).
  observe(tabId, "https://cdn.test/v/gone1.mp4", { contentType: "video/mp4" });
  await settle(15);
  assert.equal((await scanIn(tabId)).items.find((i) => i.url.endsWith("gone1.mp4")).status, "ready");
});

test("a post-response abort never marks a healthy URL gone (MSE facade)", async () => {
  const tabId = 42;
  const url = "https://cdn.test/v/facade.mp4";
  const requestId = "facade-1";
  bgStub.events.beforeRequest.fire({ tabId, frameId: 0, requestId, url, type: "media" });
  // A 200 with a real body: the URL works.
  bgStub.events.responseStarted.fire({
    tabId,
    frameId: 0,
    requestId,
    url,
    statusCode: 200,
    responseHeaders: [{ name: "content-type", value: "video/mp4" }],
  });
  await settle(15);

  // The player then aborts its range read; the same id errors *after* answering.
  bgStub.events.errorOccurred.fire({ tabId, frameId: 0, requestId, url, type: "media", error: "net::ERR_ABORTED" });
  await settle(15);

  const item = (await scanIn(tabId)).items.find((i) => i.url === url);
  assert.ok(item, "the served URL is a row");
  assert.notEqual(item.status, "gone", "a 2xx-then-abort must not be read as a dead URL");
});

test("an unsafe title is tamed, not dropped", () => {
  assert.equal(makeFilename("a/b:c*d?e\"f<g>h|i", "mp4"), "a_b_c_d_e_f_g_h_i.mp4");
  assert.equal(makeFilename("line\nbreak\ttab", "mp4"), "line_break_tab.mp4");
  assert.equal(makeFilename("  spaced   out  ", "mp4"), "spaced out.mp4");
  // 120 characters of stem, then the extension.
  assert.equal(makeFilename("x".repeat(200), "mp4").length, 124);
  assert.equal(sanitizeFilename("", "fallback"), "fallback");
});

test("the download folder keeps its nesting and refuses to climb out", () => {
  // The bug this guards: every slash was rewritten to `_`, so asking for
  // `Videos/NerdyPrince` quietly produced one flat folder named
  // `Videos_NerdyPrince`. Chrome's downloads API takes subdirectories.
  assert.equal(sanitizeSubfolder("NerdyPrince/proof"), "NerdyPrince/proof");
  assert.equal(sanitizeSubfolder("Videos\\NerdyPrince"), "Videos/NerdyPrince");
  assert.equal(sanitizeSubfolder("a//b///c"), "a/b/c");
  assert.equal(sanitizeSubfolder("Magpie"), "Magpie");

  // Traversal and hidden files are dropped segment by segment.
  assert.equal(sanitizeSubfolder("../etc"), "etc");
  assert.equal(sanitizeSubfolder(".."), "");
  assert.equal(sanitizeSubfolder("../../.."), "");
  assert.equal(sanitizeSubfolder(".hidden/name"), "hidden/name");
  assert.equal(sanitizeSubfolder("/abs/path/"), "abs/path");

  // Nothing usable, or an absolute path, still lands inside the download dir.
  assert.equal(sanitizeSubfolder(""), "");
  assert.equal(sanitizeSubfolder("   "), "");
  assert.equal(sanitizeSubfolder(null), "");
  assert.equal(sanitizeSubfolder("bad:name?/x*y"), "bad_name_/x_y");

  // The cap counts separators: 78 + "/" + 1 fits, one more letter does not, and
  // the segment that would overflow is dropped whole rather than truncated.
  assert.equal(sanitizeSubfolder(`${"a".repeat(78)}/b`), `${"a".repeat(78)}/b`);
  assert.equal(sanitizeSubfolder(`${"a".repeat(79)}/b`), "a".repeat(79));
  assert.equal(sanitizeSubfolder("x".repeat(200)), "x".repeat(80));
});

// ===========================================================================
// Regression tests for the one-click target picker and download stalls
// ===========================================================================

test("one-click blob download picks the video whose poster id matches, not the newest row", async () => {
  const tabId = 311;
  const sender = { tab: { id: tabId }, frameId: 0 };
  const posterFor = (id) => `https://img.test/amplify_video_thumb/${id}/img/x.jpg`;

  // Two videos are on the page; video A was fetched first, video B second
  // (B is therefore newer and would win a naive "newest row" pick).
  await bgMessage(
    { type: "DETECTED", url: "https://video.test/amplify_video/1111111111111111111/pl/a.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  await settle(20);
  await bgMessage(
    { type: "DETECTED", url: "https://video.test/amplify_video/2222222222222222222/pl/b.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  await settle(20);

  // User clicks the Download button on video A (poster carries A's id).
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://page.test/",
      title: "Page",
      src: "blob:https://page.test/abcdef",
      poster: posterFor("1111111111111111111"),
      blobKey: "1111111111111111111",
      duration: 12,
    },
    sender
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const job = (await jobsIn())[r.jobId];
  assert.ok(job, "job was persisted");
  assert.match(job.url, /1111111111111111111/, `expect video A's stream, got ${job.url}`);
});

test("one-click non-blob download prefers an exact <source> URL the scan knows", async () => {
  const tabId = 312;
  const sender = { tab: { id: tabId }, frameId: 0 };
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/site/a.mp4", contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/site/b.mp4", contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await settle(20);

  // The element's currentSrc is empty, but a <source> child names a.mp4.
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://page.test/",
      title: "Page",
      src: "",
      sources: ["", "https://cdn.test/site/a.mp4"],
      poster: "",
      blobKey: "elA",
    },
    sender
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const job = (await jobsIn())[r.jobId];
  assert.equal(job.url, "https://cdn.test/site/a.mp4");
});

test("normalizeUrl keeps selector parameters even when their values look opaque", async () => {
  const tabId = 313;
  const sender = { tab: { id: tabId }, frameId: 0 };
  const urlA = "https://cdn.test/stream?videoId=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&token=111111111111";
  const urlB = "https://cdn.test/stream?videoId=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB&token=222222222222";
  await bgMessage({ type: "DETECTED", url: urlA, contentType: "video/mp4", pageUrl: "https://page.test/" }, sender);
  await bgMessage({ type: "DETECTED", url: urlB, contentType: "video/mp4", pageUrl: "https://page.test/" }, sender);
  await settle(20);
  const items = (await scanIn(tabId)).items;
  assert.equal(items.length, 2, "two different videoIds must stay two rows");
  assert.equal(items[0].normalized === items[1].normalized, false);
});

test("a 404 on one segment never strikes through the playlist in the same folder", async () => {
  const tabId = 314;
  const sender = { tab: { id: tabId }, frameId: 0 };
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/hls/v0/index.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  await settle(20);
  // A stale segment inside the same folder 404s. Previously markUnavailable
  // matched any row in that directory (the playlist!) and marked it gone.
  bgStub.events.completed.fire(
    {
      tabId,
      frameId: 0,
      requestId: "miss-seg-1",
      url: "https://cdn.test/hls/v0/old-segment.ts",
      statusCode: 404,
      type: "other",
      responseHeaders: [],
    },
    ["responseHeaders"]
  );
  await settle(20);
  const item = (await scanIn(tabId)).items.find((i) => i.url.endsWith("index.m3u8"));
  assert.ok(item, "the playlist row exists");
  assert.notEqual(item.status, "gone", "one dead segment must not kill the playlist");
});

test("a segment requested before its playlist response does not become a row", async () => {
  const tabId = 315;
  // Segment arrives first (in-flight startup burst), playlist arrives 20ms later.
  // onBeforeRequest sees the playlist URL immediately, so the sibling check
  // knows the playlist is on its way.
  const segReq = { tabId, frameId: 0, requestId: "r-seg-first", url: "https://cdn.test/race/v0/seg0.ts", type: "other" };
  bgStub.events.beforeRequest.fire(segReq);
  bgStub.events.beforeRequest.fire({ tabId, frameId: 0, requestId: "r-pl-first", url: "https://cdn.test/race/master.m3u8", type: "other" });
  bgStub.events.responseStarted.fire({
    ...segReq,
    responseHeaders: [{ name: "content-type", value: "video/mp2t" }],
  });
  await settle(20);
  let items = (await scanIn(tabId)).items;
  assert.equal(items.some((i) => i.url.endsWith("seg0.ts")), false, "segment must not become a row while its playlist is in flight");

  // Playlist response lands: it becomes the one row.
  bgStub.events.responseStarted.fire({
    tabId,
    frameId: 0,
    requestId: "r-pl-first",
    url: "https://cdn.test/race/master.m3u8",
    responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
  });
  await settle(20);
  items = (await scanIn(tabId)).items;
  assert.equal(items.some((i) => i.url.endsWith("master.m3u8")), true);
  assert.equal(items.filter((i) => i.url.endsWith(".ts")).length, 0);
});

// ===========================================================================
// Regression tests for one-click "wrong video" and stale-context handling
// ===========================================================================

test("opaque-looking query values on non-volatile params never merge two videos", async () => {
  const tabId = 316;
  const sender = { tab: { id: tabId }, frameId: 0 };
  const hashA = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  const hashB = "ZyXwVuTsRqPoNmLkJiHgFeDcBa987654";
  await bgMessage(
    { type: "DETECTED", url: `https://cdn.test/stream?media=${hashA}&token=111111111111`, contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await bgMessage(
    { type: "DETECTED", url: `https://cdn.test/stream?media=${hashB}&token=222222222222`, contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await settle(20);
  const items = (await scanIn(tabId)).items;
  assert.equal(items.length, 2, "two distinct media hashes must stay two rows");
  // The same video re-requested with a rotated signature token stays one row.
  await bgMessage(
    { type: "DETECTED", url: `https://cdn.test/stream?media=${hashA}&token=999999999999`, contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await settle(20);
  assert.equal((await scanIn(tabId)).items.length, 2, "a rotated token param must dedupe onto the same row");
});

test("one-click blob download never picks an unrelated row from a shared page title", async () => {
  const tabId = 317;
  const sender = { tab: { id: tabId }, frameId: 0 };
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/feed/a.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://social.test/home" },
    sender
  );
  await settle(15);
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/feed/b.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://social.test/home" },
    sender
  );
  await settle(15);

  // The clicked element shares only the page title with the rows (no poster
  // id, no item label). Picking the newest row (b) would be the wrong video.
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://social.test/home",
      title: "Home / Social",
      src: "blob:https://social.test/xyz",
      blobSrc: "blob:https://social.test/xyz",
      poster: "https://img.test/thumb/not-an-id.jpg",
      blobKey: "el-abcdef12",
      elId: "el-abcdef12",
      itemTitle: "",
      play: { currentTime: 0, duration: 0 },
    },
    sender
  );
  // Ambiguous: 2 stream groups and no evidence — it must refuse, not guess.
  assert.equal(r.ok, false, `an ambiguous tab must refuse, got ${JSON.stringify(r)}`);
  assert.match(r.error, /شناسایی نشد/);
});

test("a remembered per-element binding wins over a newer unrelated row", async () => {
  const tabId = 318;
  const sender = { tab: { id: tabId }, frameId: 0 };
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/a/stream.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  await settle(15);
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/b/stream.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  await settle(15);

  const key = "my-element-key";
  // First click on the element with exact no-URL evidence is ambiguous — but
  // when the element itself exposes a non-blob URL, it binds that element.
  const first = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://page.test/",
      title: "Page",
      src: "https://cdn.test/a/stream.m3u8",
      blobKey: key,
      elId: key,
    },
    sender
  );
  assert.equal(first.ok, true, JSON.stringify(first));

  // Later, a newer row arrives in the tab and the same element is clicked
  // again with only its blob: URL + key: the remembered binding still wins.
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/c/stream.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  await settle(15);
  const second = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://page.test/",
      title: "Page",
      src: "blob:https://page.test/111",
      blobSrc: "blob:https://page.test/111",
      blobKey: key,
      elId: key,
    },
    sender
  );
  assert.equal(second.ok, true, JSON.stringify(second));
  const job = (await jobsIn())[second.jobId];
  assert.equal(job.url, "https://cdn.test/a/stream.m3u8", "the remembered element target wins");
});

test("a common numeric id in the page URL is not treated as the clicked element's media id", async () => {
  const tabId = 319;
  const sender = { tab: { id: tabId }, frameId: 0 };
  // Every stream and page share the author's post id 1234567890; the real
  // media ids differ. The clicked element's poster carries its own id.
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/author/1234567890/video-a.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://social.test/author/1234567890" },
    sender
  );
  await settle(15);
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/author/1234567890/video-b.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://social.test/author/1234567890" },
    sender
  );
  await settle(15);
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://social.test/author/1234567890",
      title: "Author / Social",
      src: "blob:https://social.test/aaa",
      blobSrc: "blob:https://social.test/aaa",
      poster: "https://img.test/thumb/9876543210987654321/img/x.jpg",
      blobKey: "9876543210987654321",
      itemTitle: "",
    },
    sender
  );
  // Neither row owns the poster's media id, so the page path's shared author
  // id must not match both and pick whichever is newest.
  assert.equal(r.ok, false, `shared page id must not select a row, got ${JSON.stringify(r)}`);
});

test("a poster media id still picks its own row when the URL carries it in a query", async () => {
  const tabId = 320;
  const sender = { tab: { id: tabId }, frameId: 0 };
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/stream?videoId=1111111111111111111", contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await settle(15);
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/stream?videoId=2222222222222222222", contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await settle(15);
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://page.test/",
      title: "Page",
      src: "blob:https://page.test/bbb",
      blobSrc: "blob:https://page.test/bbb",
      poster: "https://img.test/amplify_video_thumb/1111111111111111111/img/x.jpg",
      blobKey: "1111111111111111111",
    },
    sender
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const job = (await jobsIn())[r.jobId];
  assert.match(job.url, /1111111111111111111/, `expect video A's stream, got ${job.url}`);
});

test("one-click on a fragment URL resolves to the playlist beside it, not the segment", async () => {
  const tabId = 321;
  const sender = { tab: { id: tabId }, frameId: 0 };
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/hls/master.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  await settle(15);
  // A fragment/segment is reported by an <video src> (or came from webRequest):
  // it must never become a downloadable target of its own beside a playlist.
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://page.test/",
      title: "Page",
      src: "https://cdn.test/hls/v0/seg0.m4s",
      sources: ["https://cdn.test/hls/v0/seg0.m4s"],
      poster: "",
      blobKey: "el-frag1",
    },
    sender
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const job = (await jobsIn())[r.jobId];
  assert.match(job.url, /master\.m3u8$/, `expect the playlist, got ${job.url}`);
});

test("a fragment filename beside a playlist is not listed as its own row", async () => {
  const tabId = 322;
  const sender = { tab: { id: tabId }, frameId: 0 };
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/vod/master.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  await settle(15);
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/vod/init.mp4", contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await bgMessage(
    { type: "DETECTED", url: "https://cdn.test/vod/chunk-00001.mp4", contentType: "video/mp4", pageUrl: "https://page.test/" },
    sender
  );
  await settle(15);
  const urls = (await scanIn(tabId)).items.map((i) => i.url);
  assert.ok(urls.some((u) => /master\.m3u8/.test(u)), "the playlist row exists");
  assert.equal(urls.some((u) => /init\.mp4$/.test(u)), false, "init.mp4 is not a row beside its playlist");
  assert.equal(urls.some((u) => /chunk-00001\.mp4$/.test(u)), false, "chunk-00001.mp4 is not a row beside its playlist");
});


test("one-click on an audio rendition playlist downloads the full video playlist (X split-audio)", async () => {
  const tabId = 323;
  const sender = { tab: { id: tabId }, frameId: 0 };
  const master =
    "https://video.twimg.com/amplify_video/2135133811646062592/pl/hPSyfazlmc6ShHA2.m3u8?tag=29&v=214&variant_version=1";
  const audio =
    "https://video.twimg.com/amplify_video/2135133811646062592/pl/mp4a/128000/zrFwGIYUIXQqtKNp.m3u8";
  // The audio rendition arrived and is newer than the master (exactly the
  // state that produced an audio-only .mp4 on one-click).
  await bgMessage(
    { type: "DETECTED", url: master, contentType: "application/vnd.apple.mpegurl", pageUrl: "https://x.com/home" },
    sender
  );
  await settle(15);
  await bgMessage(
    { type: "DETECTED", url: audio, contentType: "application/vnd.apple.mpegurl", pageUrl: "https://x.com/home" },
    sender
  );
  await settle(15);

  const items = (await scanIn(tabId)).items;
  const audioItem = items.find((i) => i.url === audio);
  assert.ok(audioItem, "audio rendition row was tracked");
  assert.equal(audioItem.audioRendition, true, "the audio rendition is flagged");

  // One-click from the blob element whose poster carries the shared media id.
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://x.com/home",
      title: "Home / X",
      src: "blob:https://x.com/abc",
      blobSrc: "blob:https://x.com/abc",
      poster: "https://pbs.twimg.com/amplify_video_thumb/2135133811646062592/img/x.jpg",
      blobKey: "2135133811646062592",
      elId: "el-x1",
    },
    sender
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const job = (await jobsIn())[r.jobId];
  assert.match(job.url, /hPSyfazlmc6ShHA2\.m3u8/, `expect the full playlist, got ${job.url}`);
  assert.equal(job.url === audio, false);
});

test("an audio rendition never outranks the full playlist when both match the clicked element", async () => {
  const tabId = 324;
  const sender = { tab: { id: tabId }, frameId: 0 };
  const master =
    "https://video.twimg.com/amplify_video/2135133811646062592/pl/hPSyfazlmc6ShHA2.m3u8?tag=29&v=214&variant_version=1";
  const audio =
    "https://video.twimg.com/amplify_video/2135133811646062592/pl/mp4a/128000/zrFwGIYUIXQqtKNp.m3u8";
  await bgMessage(
    { type: "DETECTED", url: master, contentType: "application/vnd.apple.mpegurl", pageUrl: "https://x.com/home" },
    sender
  );
  await settle(10);
  await bgMessage(
    { type: "DETECTED", url: audio, contentType: "application/vnd.apple.mpegurl", pageUrl: "https://x.com/home" },
    sender
  );
  await settle(10);
  // Element exposes the audio URL directly (currentSrc), e.g. a broken embed.
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://x.com/home",
      title: "Home / X",
      src: audio,
      sources: [audio],
      poster: "https://pbs.twimg.com/amplify_video_thumb/2135133811646062592/img/x.jpg",
      blobKey: "2135133811646062592",
    },
    sender
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const job = (await jobsIn())[r.jobId];
  assert.match(job.url, /hPSyfazlmc6ShHA2\.m3u8/, `expect the full playlist, got ${job.url}`);
});

test("a standalone audio-rendition playlist is still downloadable (labelled audio)", async () => {
  const tabId = 325;
  const sender = { tab: { id: tabId }, frameId: 0 };
  const audio =
    "https://video.twimg.com/amplify_video/9999999999999999999/pl/mp4a/128000/onlyaudio.m3u8";
  await bgMessage(
    { type: "DETECTED", url: audio, contentType: "application/vnd.apple.mpegurl", pageUrl: "https://x.com/i/status/1" },
    sender
  );
  await settle(15);
  const r = await bgMessage(
    {
      type: "OVERLAY_DOWNLOAD",
      pageUrl: "https://x.com/i/status/1",
      title: "Status / X",
      src: audio,
      sources: [audio],
      blobKey: "el-audio1",
    },
    sender
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const job = (await jobsIn())[r.jobId];
  assert.equal(job.url, audio);
});

test("a standalone audio-rendition playlist resolves as audio (saved as .m4a)", async () => {
  const mod = await import("../core/engine.mjs");
  const hls = await import("../core/hls.mjs");
  // Unit-level: the URL heuristic + finishPlan decision.
  assert.equal(hls.isAudioRenditionUrl("https://video.twimg.com/amplify_video/1/pl/mp4a/128000/x.m3u8"), true);
  // Simulate resolveHls's standalone-media branch with an in-memory fetch.
  const playlist = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:2.0,",
    "seg0.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const fetchImpl = async (url) => {
    if (String(url).endsWith(".m3u8")) {
      return new Response(playlist, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
    }
    return new Response(new Uint8Array(0), { status: 404 });
  };
  const plan = await mod.resolveHls(
    "https://video.twimg.com/amplify_video/1/pl/mp4a/128000/x.m3u8",
    { fetchImpl, sleep: async () => {} }
  );
  assert.equal(plan.kind, "audio");
  assert.equal(plan.format, "mp4");
  assert.equal(mod.outputExt(plan.format, plan.kind), "m4a");
});

import { pickOverlayRow, resolveOverlayHls } from "../core/overlay-target.mjs";

const overlayRow = (path, discoveredAt = 0) => ({ url: `https://example.org/${path}`, kind: KIND.HLS, discoveredAt });
test("overlay prefers an uninspected ancestor over a newer HLS child", () => {
  const parent = overlayRow("master.m3u8");
  const child = overlayRow("low/index.m3u8", 42);
  assert.equal(pickOverlayRow([child, parent], new Set()), parent);
});

test("overlay resolves both playing video and split audio to the master's best variant", async () => {
  const parent = overlayRow("master.m3u8");
  const parsed = parsePlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="main",DEFAULT=YES,URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=120000,AUDIO="a"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=600000,AUDIO="a"
high/index.m3u8`, parent.url);
  const info = { ...parsed, ok: true, best: pickBestVariant(parsed.variants), isLive: true };
  for (const child of [overlayRow("low/index.m3u8"), overlayRow("audio.m3u8")]) {
    const result = await resolveOverlayHls(child, [parent, child], new Set(), async url =>
      url === parent.url ? info : { ok: true, type: "media" });
    assert.equal(result.item, parent);
    assert.equal(result.variant.uri, overlayRow("high/index.m3u8").url);
    assert.equal(result.variant.audioGroup, "a");
    assert.equal(result.live, true);
  }
});

test("overlay does not switch to another post's master on proximity or failed inspection", async () => {
  const child = overlayRow("v.m3u8?id=1");
  const other = overlayRow("master.m3u8");
  const result = await resolveOverlayHls(child, [other], new Set([other.url]), async url => {
    if (url === child.url) throw new Error("timeout");
    return { ok: true, type: "master", variants: [{ uri: overlayRow("v.m3u8?id=2").url }] };
  });
  assert.deepEqual(result, { item: child, live: false, variant: null });
});

test('X timestamped fragments select only their own master, even with another post in view', async () => {
  const tabId = 7321, sender = {tab:{id:tabId},frameId:0};
  const root = 'https://video.twimg.com/amplify_video/1234567890123456789';
  const master = root+'/pl/qwerty.m3u8?tag=29';
  const piece = root+'/vid/avc1/2000/4000/1178x720/abc_xyz.m4s?tag=29';
  const direct = root+'/vid/avc1/1178x720/whole.mp4';
  for (const url of [piece,root+'/aud/mp4a/0/0/128000/abc.mp4',root+'/vid/avc1/0/0/440x270/xyz.mp4',direct,master,master.replace('789','780')]) {
    await bgMessage({type:'DETECTED',url,contentType:url.includes('m3u8')?'application/vnd.apple.mpegurl':'video/mp4'},sender);
  }
  const urls = (await scanIn(tabId)).items.map(i=>i.url);
  assert.ok(urls.includes(direct));
  assert.equal(urls.filter(u=>/\/(vid|aud)\/\w+\/\d+\/\d+\//.test(u)).length,0);
  for (const src of [piece,'blob:https://x.com/synthetic']) {
    const r = await bgMessage({type:'OVERLAY_DOWNLOAD',src,recent:[piece]},sender);
    assert.equal((await jobsIn())[r.jobId]?.url,master);
  }
  const stale = await bgMessage({type:'START_JOB',tabId,item:{url:piece,kind:'direct'}},sender);
  assert.equal(stale.job?.url,master);
  const missing = await bgMessage({type:'START_JOB',tabId,item:{url:piece.replace('1234','8888'),kind:'direct'}},sender);
  assert.equal(missing.ok,false);
});

test('X timeline: clicked poster beats neighbouring preload and opaque fragments', async () => {
  const sender = {tab:{id:7322},frameId:0};
  const id = '1234567890123456789';
  const root = `https://video.twimg.com/ext_tw_video/${id}`;
  const master = root+'/pl/master.m3u8';
  const neighbour = master.replace(id,'2234567890123456789');
  const piece = root+'/vid/avc1/720x480/opaque.m4s?tag=1';
  const click = {type:'OVERLAY_DOWNLOAD',pageUrl:'https://x.com/home',src:'blob:https://x.com/feed',
    poster:`https://pbs.twimg.com/ext_tw_video_thumb/${id}/pu/img/x.jpg`,blobKey:id};
  for (const url of [master,neighbour,piece]) {
    await bgMessage({type:'DETECTED',url,contentType:url.includes('m3u8')?'application/vnd.apple.mpegurl':'video/mp4'},sender);
  }
  for (const recent of [[piece,neighbour],[neighbour,master],[]]) {
    const r = await bgMessage({...click,recent},sender);
    assert.equal((await jobsIn())[r.jobId]?.url,master);
  }
  const missing = await bgMessage({...click,poster:click.poster.replace(id,'3234567890123456789'),blobKey:'3234567890123456789',recent:[neighbour]},sender);
  assert.equal(missing.ok,false);
  for (const recent of [[neighbour,master],[neighbour]]) {
    const ambiguous = await bgMessage({...click,poster:'',blobKey:'el-abc',recent},sender);
    assert.equal(ambiguous.ok,false);
  }
});

// --- Dedicated YouTube system ------------------------------------------------
import { YT_WATCH, youtubeId, extractPlayerResponse, youtubePlayerRequest, youtubeSummary, youtubeChoices, pickYoutubeTracks, youtubeVariantUri, parseYoutubeVariantUri } from "../core/youtube.mjs";

const ytMeta = {
  playabilityStatus: { status: "OK" },
  videoDetails: { videoId: "yYb6E49spEA", title: "رادار پیامکی", lengthSeconds: "618" },
  streamingData: { adaptiveFormats: [
    { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', width: 1920, height: 1080, fps: 30, bitrate: 2300000, contentLength: "19732580", url: "https://rr2---sn.googlevideo.com/videoplayback?itag=137&sig=abc" },
    { itag: 136, mimeType: 'video/mp4; codecs="avc1.4D401F"', width: 1280, height: 720, fps: 30, bitrate: 980847, contentLength: "7598880", url: "https://rr2---sn.googlevideo.com/videoplayback?itag=136&sig=abc" },
    { itag: 248, mimeType: 'video/webm; codecs="vp9"', width: 1920, height: 1080, bitrate: 2500000, contentLength: "25430698", url: "https://rr2---sn.googlevideo.com/videoplayback?itag=248" },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130784, contentLength: "10009151", url: "https://rr2---sn.googlevideo.com/videoplayback?itag=140&sig=abc" },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130794, contentLength: "10009151", xtags: "drc", url: "https://rr2---sn.googlevideo.com/videoplayback?itag=140&xtags=drc" },
    { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 127707, contentLength: "9310716", url: "https://rr2---sn.googlevideo.com/videoplayback?itag=251" },
    { itag: 999, mimeType: 'video/mp4; codecs="avc1.4D401F"', height: 720, contentLength: "0", signatureCipher: "s=foo&url=https://rr2---sn.googlevideo.com/videoplayback" },
    { itag: 998, mimeType: 'video/mp4; codecs="avc1.4D401F"', height: 480, contentLength: "0", type: "FORMAT_STREAM_TYPE_OTF", url: "https://rr2---sn.googlevideo.com/videoplayback" },
  ] },
};

test("YouTube: watch URL + shorts + embed identify one video; hostile hosts are rejected", () => {
  for (const u of [
    "https://www.youtube.com/watch?v=yYb6E49spEA",
    "https://m.youtube.com/watch?v=yYb6E49spEA&t=5s",
    "https://youtu.be/yYb6E49spEA",
    "https://www.youtube.com/shorts/yYb6E49spEA",
    "https://www.youtube.com/embed/yYb6E49spEA",
    "https://www.youtube.com/live/yYb6E49spEA?si=x",
  ]) {
    assert.equal(youtubeId(u), "yYb6E49spEA", u);
    assert.ok(YT_WATCH.test(u), u);
  }
  for (const u of [
    "https://www.youtube.com/watch?v=bad",
    "https://www.youtube.com/playlist?list=PLx",
    "https://evil.test/watch?v=yYb6E49spEA",
    "https://www.youtube.com.evil.test/watch?v=yYb6E49spEA",
    "https://youtube.com/redirect?q=https://evil.test/watch?v=yYb6E49spEA",
  ]) assert.equal(youtubeId(u), "", u);
});

test("YouTube: HTML player response extraction survives braces and quotes inside strings", () => {
  const p = { videoId: "yYb6E49spEA", playabilityStatus: { status: "OK" }, streamingData: { adaptiveFormats: ytMeta.streamingData.adaptiveFormats }, note: 'a } "quote"' };
  const html = `<script>var ytInitialPlayerResponse = ${JSON.stringify(p)}; var meta = 1;</script><script>var x = {};</script>`;
  const got = extractPlayerResponse(html);
  assert.equal(got.played, undefined);
  assert.equal(got.streamingData.adaptiveFormats.length, ytMeta.streamingData.adaptiveFormats.length);
  assert.equal(got.note, 'a } "quote"');
  assert.equal(extractPlayerResponse("no player"), null);
  assert.equal(extractPlayerResponse("<script>ytInitialPlayerResponse = {broken;</script>"), null);
});

test("YouTube: selects only direct H.264/AAC, excludes cipher/OTF and prefers highest audio", () => {
  const s = youtubeSummary(ytMeta);
  assert.equal(s.ok, true);
  assert.deepEqual(s.video.map(v => v.height), [1080, 720]);
  assert.deepEqual(s.audio.map(a => a.mime), ['audio/mp4; codecs="mp4a.40.2"', 'audio/mp4; codecs="mp4a.40.2"']);
    assert.equal(s.audio[0].bitrate, 130784, "normal AAC is preferred over DRC"); assert.equal(s.audio.length, 2);
  const picked = pickYoutubeTracks(ytMeta, { height: 720, itag: 136 });
  assert.equal(picked.video.itag, 136); assert.equal(picked.audio.itag, 140); assert.equal(picked.audio.bitrate, 130784);
  assert.equal(picked.height, 720);
  assert.equal(parseYoutubeVariantUri(youtubeVariantUri(136, 720)).height, 720);
  assert.throws(() => pickYoutubeTracks(ytMeta, { height: 4320, itag: 1 }), /کیفیت/);
  const noAudio = youtubeSummary({ ...ytMeta, streamingData: { adaptiveFormats: [ytMeta.streamingData.adaptiveFormats[0]] } });
  assert.equal(noAudio.ok, false);
  assert.equal(youtubeSummary({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in" } }).ok, false);
  assert.deepEqual(youtubeChoices(ytMeta).filter(f => f.kind === "video").map(f => f.itag), [137, 136]);
  assert.equal(youtubePlayerRequest("yYb6E49spEA", "visitor").context.client.visitorData, "visitor");
  // no signed URL may leak into the summary stored in scan rows
  assert.equal(JSON.stringify(s).includes("sig=abc"), false);
  assert.equal(JSON.stringify(s).includes("googlevideo"), false);
});

test("YouTube: ranged downloader verifies ranges, retries and produces merged playable MP4", async () => {
  const { runYoutubeTracks, fetchRanged } = await import("../core/youtube-job.mjs");
  assert.equal(typeof runYoutubeTracks, "function");
  const fs = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  if (fs.existsSync("/tmp/yt-a-full.m4a") && fs.existsSync("/tmp/yt-v-full.mp4")) {
    const v = fs.readFileSync("/tmp/yt-v-full.mp4"), a = fs.readFileSync("/tmp/yt-a-full.m4a");
    const calls = [];
    const fake = async (url, opts) => {
      calls.push({ url, range: opts.headers.Range });
      const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.Range);
      const start = +m[1], end = +m[2];
      if (calls.length === 2) return { status: 503, headers: new Headers() };
      const src = url.includes("audio") ? a : v;
      return { status: 206, headers: new Headers({ "content-range": `bytes ${start}-${end}/${src.length}` }), arrayBuffer: async () => src.subarray(start, end + 1) };
    };
    let progress = 0;
    const merged = await runYoutubeTracks("https://test.test/video", "https://test.test/audio", { video: v.length, audio: a.length }, { fetchImpl: fake, chunk: 30 * 1024 * 1024, onProgress: n => { progress = n; } });
    assert.ok(progress === v.length + a.length);
    const tracks = parseTracks(merged);
    assert.equal(tracks.video.width, 1920); assert.equal(tracks.video.height, 1080);
    assert.equal(tracks.audio.codec, "mp4a"); assert.equal(tracks.audio.channels, 2);
    const out = "/tmp/magpie-yt-test-merged.mp4"; fs.writeFileSync(out, merged);
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height", "-of", "json", out]).toString());
    const err = execFileSync("ffmpeg", ["-v", "error", "-i", out, "-f", "null", "-"], { stdio: ["pipe", "pipe", "pipe"] }).toString();
    assert.equal(err.trim(), "");
    assert.equal(probe.streams.filter(s => s.codec_type === "video" && s.codec_name === "h264").length, 1);
    assert.equal(probe.streams.filter(s => s.codec_type === "audio" && s.codec_name === "aac").length, 1);
    await fetchRanged("https://test.test/x", 0, { fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array(40), headers: new Headers() }) });
    await assert.rejects(() => fetchRanged("https://test.test/x", 50, { fetchImpl: async () => ({ status: 206, headers: new Headers({ "content-range": "bytes 0-50/50" }), arrayBuffer: async () => new Uint8Array(10) }) }), e => e.code === "RANGE_MISMATCH");
  }
});
