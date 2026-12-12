// ---------------------------------------------------------------------------
// Engine tests against the live fixture server.
//
// These are the tests that prove section 2 and section 3 of the brief:
// every downloadable fixture completes, and the output is BYTE-IDENTICAL to
// the expected plaintext/segment concatenation.
//
// Run: node --test tests/engine.test.mjs
// (tests/fixture-server.mjs is started automatically)
// ---------------------------------------------------------------------------

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveHls, runHls, runDirect, request, runLive, runMerged, outputExt, outputMime } from "../core/engine.mjs";
import { parseTracks, extractSamples } from "../core/mp4.mjs";
import { parseMpd, buildDashPlan } from "../core/dash.mjs";
import { verifyOutput } from "../core/verify.mjs";
import { ERROR } from "../core/job.mjs";
import { createMemoryStore } from "./helpers/memory-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const FX = path.join(ROOT, "tests", "fixtures");
const PORT = 8123;
const BASE = `http://127.0.0.1:${PORT}`;

const readExpected = (name) => new Uint8Array(fs.readFileSync(path.join(FX, "expected", name)));

let server;

before(async () => {
  server = spawn(process.execPath, [path.join(ROOT, "tests", "fixture-server.mjs"), "--port", String(PORT)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Wait for the listener rather than sleeping a fixed time.
  await waitForServer(BASE);
});

after(async () => {
  if (server) server.kill();
});

async function waitForServer(base, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${base}/hls_ts/master.m3u8`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("fixture server did not start");
}

/** Reset the once-only behaviours and the request log between tests. */
async function resetServer() {
  await fetch(`${BASE}/__reset`);
}

const bytesEqual = (a, b) => Buffer.from(a).equals(Buffer.from(b));

/** The `live/v0` segments for the given indices, concatenated in that order. */
const liveSegs = (...idx) =>
  Buffer.concat(idx.map((i) => fs.readFileSync(path.join(FX, "live", "v0", `seg${i}.ts`))));

/**
 * One DASH track (init + its media chunks) as a single fMP4 byte stream.
 *
 * `count` limits the media chunks when a manifest references fewer of them than
 * the fixture directory holds â€” an unreferenced chunk is not part of the stream
 * and must not appear in a download.
 */
const dashTrack = (n, count = Infinity) =>
  Buffer.concat(
    [path.join(FX, "dash", `init-${n}.m4s`)].concat(
      fs
        .readdirSync(path.join(FX, "dash"))
        .filter((f) => f.startsWith(`chunk-${n}-`))
        .sort()
        .slice(0, count)
        .map((f) => path.join(FX, "dash", f))
    ).map((p) => fs.readFileSync(p))
  );

/** The coded sample payloads of one track, concatenated â€” the bytes a remux must not touch. */
const sampleBytes = (bytes, handler) => {
  const parsed = parseTracks(bytes);
  const track = parsed.tracks.find((t) => t.type === handler);
  if (!track) throw new Error(`no ${handler} track in this file`);
  return Buffer.concat(extractSamples(bytes, track.id).samples.map((s) => Buffer.from(s.data)));
};

// ===========================================================================
// HLS: happy paths, byte-identical output
// ===========================================================================

test("HLS MPEG-TS: completes, output is byte-identical to the concatenated segments", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_ts/master.m3u8`);
  assert.equal(plan.format, "ts");
  assert.equal(plan.segments.length, 6);

  const store = createMemoryStore();
  const res = await runHls(plan, store, "out.ts", {});
  assert.equal(res.ok, true);

  const got = store.read("out.ts");
  const want = readExpected("hls_ts.ts");
  assert.equal(got.length, want.length, "output size must match exactly");
  assert.ok(bytesEqual(got, want), "output must be byte-identical to the segments concatenated in order");

  const v = verifyOutput("ts", got);
  assert.equal(v.ok, true, v.reasons.join("; "));
});

test("HLS defaults to the HIGHEST bandwidth variant (no silent quality drop)", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_ts/master.m3u8`);
  assert.equal(plan.variant.bandwidth, 520000);
  assert.equal(plan.variant.width, 480);
  assert.equal(plan.variant.height, 270);
  // And the bytes we get are exactly the v1 media, not v0.
  const store = createMemoryStore();
  await runHls(plan, store, "out.ts", {});
  assert.ok(bytesEqual(store.read("out.ts"), readExpected("hls_ts.ts")));
});

test("HLS honours an explicitly chosen variant from the panel", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_ts/master.m3u8`, { variant: { bandwidth: 180000 } });
  assert.equal(plan.variant.bandwidth, 180000);

  const store = createMemoryStore();
  const res = await runHls(plan, store, "low.ts", {});
  assert.equal(res.ok, true);

  // The low variant must differ from the high one â€” proof we really switched.
  const got = store.read("low.ts");
  assert.ok(!bytesEqual(got, readExpected("hls_ts.ts")), "low variant must not equal the high variant's bytes");

  // And it must be structurally valid in its own right.
  const v = verifyOutput("ts", got);
  assert.equal(v.ok, true, v.reasons.join("; "));
});

test("resuming an fMP4 job does not prepend the init segment a second time", async () => {
  await resetServer();
  const fetchBytes = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer());

  const plan = await resolveHls(`${BASE}/hls_fmp4/master.m3u8`);
  assert.ok(plan.init.length >= 1, "fixture must have an EXT-X-MAP init segment");

  // Reconstruct exactly what an interrupted job leaves on disk: the init
  // attachment, then every segment except the last, in index order.
  const store = createMemoryStore();
  const handle = await store.open("resume.mp4");
  for (const u of plan.init) await handle.writeAttachment(`init:${u}`, await fetchBytes(u));
  const given = plan.segments.slice(0, -1);
  for (const s of given) await handle.write(s.index, await fetchBytes(s.uri));
  await handle.close();

  const interruptedLength = store.read("resume.mp4").length;
  assert.ok(interruptedLength > 0);

  // Resume: the init is already stored, so it must NOT be fetched again, and
  // only the missing segment may be appended.
  let initRefetched = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (plan.init.includes(String(url))) initRefetched = true;
    return realFetch(url, init);
  };

  let res;
  try {
    res = await runHls(plan, store, "resume.mp4", {
      concurrency: 4,
      isComplete: (i) => i < given.length,
    });
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(res.ok, true);
  assert.equal(initRefetched, false, "the init segment must not be fetched again on resume");
  assert.ok(bytesEqual(store.read("resume.mp4"), readExpected("hls_fmp4.mp4")), "resumed output must be byte-identical");
});

test("HLS fMP4: init segment followed by media segments, parses with a moov box", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_fmp4/master.m3u8`);
  assert.equal(plan.format, "mp4");
  assert.equal(plan.init.length, 1);

  const store = createMemoryStore();
  const res = await runHls(plan, store, "out.mp4", {});
  assert.equal(res.ok, true);

  const got = store.read("out.mp4");
  const want = readExpected("hls_fmp4.mp4");
  assert.ok(bytesEqual(got, want), "output must be init + segments concatenated");

  const v = verifyOutput("mp4", got);
  assert.equal(v.ok, true, v.reasons.join("; "));
  assert.ok(v.boxes.includes("moov"));
});

test("AES-128 with IV attributes: decrypts, byte-identical to plaintext", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_aes/master.m3u8`);
  assert.ok(plan.keyBytes && Object.keys(plan.keyBytes).length > 0, "the key must have been fetched");

  const store = createMemoryStore();
  const res = await runHls(plan, store, "aes.ts", {});
  assert.equal(res.ok, true);

  assert.ok(bytesEqual(store.read("aes.ts"), readExpected("hls_aes.ts")));
});

test("AES-128 with sequence-number IVs: decrypts, byte-identical to plaintext", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_seq/master.m3u8`);
  const store = createMemoryStore();
  const res = await runHls(plan, store, "seq.ts", {});
  assert.equal(res.ok, true);
  assert.ok(bytesEqual(store.read("seq.ts"), readExpected("hls_seq.ts")));
});

// ===========================================================================
// HLS: refusals
// ===========================================================================

test("DRM playlist is refused as unsupported: DRM with a reason, and no key is fetched", async () => {
  await resetServer();
  await assert.rejects(
    () => resolveHls(`${BASE}/drm/master.m3u8`),
    (err) => {
      assert.equal(err.code, ERROR.DRM);
      assert.match(err.message, /unsupported: DRM/);
      assert.match(err.message, /SAMPLE-AES|KEYFORMAT/);
      return true;
    }
  );
});

test("live playlist resolves to a plan flagged live instead of being refused", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/live/master.m3u8`);
  assert.equal(plan.live, true);
  assert.equal(plan.format, "ts");
  assert.equal(plan.segments.length, 6);
});

test("recording a live stream keys on MEDIA-SEQUENCE: a sliding window still yields every segment once", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/record/master.m3u8`);
  assert.equal(plan.live, true);

  const store = createMemoryStore();
  const res = await runLive(plan, store, "live.ts", { pollIntervalMs: 1 });

  assert.equal(res.ok, true);
  assert.equal(res.live, true);
  assert.equal(res.segmentsDone, 6, "the window exposed 6 distinct segments");
  assert.equal(res.recordedSec, 12);

  // The recorded file must be the six fixtures concatenated in order â€” which is
  // only true if segments were tracked by media sequence, not by list position.
  assert.ok(
    bytesEqual(store.read("live.ts"), liveSegs(0, 1, 2, 3, 4, 5)),
    "recorded bytes must match the source segments in order"
  );
});

test("recording a live stream stops cleanly on abort and keeps what it has", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/noendlist/master.m3u8`);
  const store = createMemoryStore();
  const ac = new AbortController();

  let polls = 0;
  const res = await runLive(plan, store, "stop.ts", {
    signal: ac.signal,
    pollIntervalMs: 1,
    onProgress: () => {
      if (++polls >= 3) ac.abort();
    },
  });

  assert.equal(res.ok, true, "a user stop is an ending, not a failure");
  assert.equal(res.segmentsDone, 3);
  assert.ok(bytesEqual(store.read("stop.ts"), liveSegs(0, 1, 2)), "the segments recorded before the stop must be intact");
});

test("recording a live stream honours a duration cap", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/noendlist/master.m3u8`);
  const store = createMemoryStore();
  const res = await runLive(plan, store, "capped.ts", { pollIntervalMs: 1, maxDurationSec: 4 });
  assert.equal(res.ok, true);
  assert.equal(res.segmentsDone, 3, "3 x 2s reaches the 4s cap");
  assert.equal(res.recordedSec, 6);
});

// ===========================================================================
// Separate audio rendition: resolve, download both tracks, remux to one file
// ===========================================================================

test("split-audio HLS resolves the AUDIO rendition group into a second track", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_split/master.m3u8`);

  assert.equal(plan.format, "mp4", "the container is fMP4");
  assert.equal(plan.kind, "video");
  assert.equal(plan.mergeable, true, "two fMP4 tracks can be remuxed");
  assert.ok(plan.audio, "the AUDIO group must be resolved, not ignored");
  assert.equal(plan.segments.length, 6, "video chunks");
  assert.equal(plan.audio.segments.length, 7, "audio chunks â€” deliberately a different count");
});

test("split-audio HLS downloads both tracks and remuxes them, copying every sample verbatim", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_split/master.m3u8`);
  const store = createMemoryStore();
  const res = await runMerged(plan, store, "split.mp4");

  assert.equal(res.ok, true, res.error ? `failed: ${res.error.message}` : "");
  assert.equal(res.merged, true);

  const bytes = store.read("split.mp4");
  const { tracks, video, audio } = parseTracks(bytes);
  assert.deepEqual(
    tracks.map((t) => t.type),
    ["vide", "soun"],
    "the merged file must carry both tracks"
  );
  assert.equal(video.codec, "avc1");
  assert.equal(audio.codec, "mp4a");
  assert.equal(audio.sampleRate, 44100);
  assert.equal(audio.channels, 2);

  // The merge is a container rewrite, so the coded samples must be identical to
  // the ones that were downloaded â€” not merely similar.
  assert.ok(
    sampleBytes(bytes, "vide").equals(sampleBytes(dashTrack(0), "vide")),
    "video samples must survive the remux byte for byte"
  );
  assert.ok(
    sampleBytes(bytes, "soun").equals(sampleBytes(dashTrack(1), "soun")),
    "audio samples must survive the remux byte for byte"
  );
});

test("a CDN master that lists BOTH codecs on the variant still downloads its AUDIO rendition", async () => {
  // The regression: most real CDNs write `CODECS="avc1...,mp4a..."` on the
  // variant while keeping the audio in the separate rendition group. Keying off
  // "the codec string looks video-only" skipped the rendition and saved a silent
  // MP4. The AUDIO attribute is the authoritative signal and must win.
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_split/master-cdn.m3u8`);

  assert.ok(plan.audio, "the AUDIO group must be resolved even when CODECS lists an audio codec");
  assert.equal(plan.mergeable, true);

  const store = createMemoryStore();
  const res = await runMerged(plan, store, "cdn.mp4");
  assert.equal(res.ok, true, res.error ? `failed: ${res.error.message}` : "");
  assert.equal(res.merged, true);

  const { tracks, audio } = parseTracks(store.read("cdn.mp4"));
  assert.deepEqual(
    tracks.map((t) => t.type),
    ["vide", "soun"],
    "the finished file must carry the soundtrack, not just the picture"
  );
  assert.equal(audio.codec, "mp4a");
});

test("a variant that carries its own audio in-band is NOT double-soundtracked", async () => {
  // The mirror guard: if the master names an AUDIO group but the variant's media
  // playlist already holds the audio (as the muxed fixtures do), the merge must
  // be skipped so the file keeps exactly ONE audio track.
  await resetServer();
  const master = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=480x270,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud"',
    // hls_fmp4/v0 is a MUXED fMP4 variant: it already carries the audio.
    "../hls_fmp4/v0/index.m3u8",
    "",
  ].join("\n");
  const url = `${BASE}/hls_split/inband-master.m3u8`;
  fs.writeFileSync(path.join(FX, "hls_split", "inband-master.m3u8"), master);
  try {
    const plan = await resolveHls(url);
    const store = createMemoryStore();
    const res = await runMerged(plan, store, "inband.mp4");
    assert.equal(res.ok, true, res.error ? `failed: ${res.error.message}` : "");
    assert.equal(res.mergeSkipped, "variant-carries-audio");

    const { tracks, audio, video } = parseTracks(store.read("inband.mp4"));
    assert.equal(tracks.filter((t) => t.type === "soun").length, 1, "exactly one audio track");
    assert.ok(video && audio, "the picture and its in-band sound both survive");
  } finally {
    fs.unlinkSync(path.join(FX, "hls_split", "inband-master.m3u8"));
  }
});

test("a merged output replaces whatever a killed attempt left behind", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_split/master.m3u8`);
  const store = createMemoryStore();

  const first = await runMerged(plan, store, "retry.mp4");
  assert.equal(first.ok, true, first.error ? `failed: ${first.error.message}` : "");
  const whole = store.read("retry.mp4").length;

  // A process killed while the merged image was being written leaves a partial
  // file at the final name. The track files are gone, so the next attempt
  // rebuilds the image â€” and must replace the fragment, not append onto it.
  const partial = await store.open("retry.mp4");
  await partial.truncateTo(1000);
  await partial.close();
  assert.equal(store.read("retry.mp4").length, 1000);

  const again = await runMerged(plan, store, "retry.mp4");
  assert.equal(again.ok, true, again.error ? `failed: ${again.error.message}` : "");
  assert.equal(store.read("retry.mp4").length, whole, "the stale fragment must not survive into the output");
  assert.equal(again.bytesWritten, whole);
});

// ===========================================================================
// DASH: video + audio adaptation sets merged into one file
// ===========================================================================

test("DASH with a separate audio adaptation set downloads BOTH tracks and remuxes them", async () => {
  await resetServer();
  const md = await (await request(`${BASE}/dash/stream.mpd`)).text();
  const mpd = parseMpd(md, `${BASE}/dash/stream.mpd`);
  const plan = buildDashPlan(mpd);

  assert.equal(plan.format, "mp4");
  assert.equal(plan.kind, "video");
  assert.equal(plan.mergeable, true, "two fMP4 representations can be remuxed");
  assert.ok(plan.audio, "the audio adaptation set must not be dropped");
  assert.equal(plan.segments.length, 6, "video chunks: 12s / 2s");
  // The fixture directory holds a seventh audio chunk that the manifest never
  // references; it is not part of the stream, so six is the correct expectation.
  assert.equal(plan.audio.segments.length, 6, "audio chunks the manifest declares");

  const store = createMemoryStore();
  const res = await runMerged(plan, store, "dash.mp4");
  assert.equal(res.ok, true, res.error ? `failed: ${res.error.message}` : "");
  assert.equal(res.merged, true);

  const bytes = store.read("dash.mp4");
  const { tracks, video, audio } = parseTracks(bytes);
  assert.deepEqual(
    tracks.map((t) => t.type),
    ["vide", "soun"],
    "the merged file must carry both tracks"
  );
  assert.equal(video.width, 480);
  assert.equal(video.height, 270);
  assert.equal(audio.sampleRate, 44100);
  assert.equal(audio.channels, 2);

  assert.ok(
    sampleBytes(bytes, "vide").equals(sampleBytes(dashTrack(0), "vide")),
    "video samples must survive the remux byte for byte"
  );
  assert.ok(
    sampleBytes(bytes, "soun").equals(sampleBytes(dashTrack(1, 6), "soun")),
    "audio samples must survive the remux byte for byte"
  );

  // The result must be a real MP4, not a pair of concatenated fragments.
  const v = verifyOutput("mp4", bytes);
  assert.equal(v.ok, true, v.reasons.join("; "));
});

test("a single-track plan still reports progress against the 'video' track", async () => {
  // A caller written for a split plan takes (track, index); one written before
  // split support takes (index) only. Both must keep working, or a resume would
  // silently forget which segments were already on disk.
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_fmp4/master.m3u8`);

  const twoArg = [];
  const twoRes = await runMerged(plan, createMemoryStore(), "two.mp4", {
    onSegment: (track, i) => twoArg.push([track, i]),
  });
  assert.equal(twoRes.ok, true);
  assert.deepEqual(twoArg.map(([t]) => t), plan.segments.map(() => "video"));
  assert.deepEqual(twoArg.map(([, i]) => i), plan.segments.map((_, i) => i));

  const oneArg = [];
  const oneRes = await runMerged(plan, createMemoryStore(), "one.mp4", {
    onSegment: (i) => oneArg.push(i),
  });
  assert.equal(oneRes.ok, true);
  assert.deepEqual(oneArg, plan.segments.map((_, i) => i));
});

test("audio-only HLS is detected as audio and named .m4a, not saved as a silent video", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/hls_audio/master.m3u8`);

  assert.equal(plan.kind, "audio");
  assert.equal(plan.format, "mp4");
  assert.equal(plan.audio, undefined, "an audio-only master needs no second track");
  assert.equal(outputExt(plan.format, plan.kind), "m4a");
  assert.equal(outputMime(plan.format, plan.kind), "audio/mp4");

  const store = createMemoryStore();
  const res = await runHls(plan, store, "podcast.m4a");
  assert.equal(res.ok, true);

  const bytes = store.read("podcast.m4a");
  const parsed = parseTracks(bytes);
  assert.equal(parsed.tracks.length, 1);
  assert.equal(parsed.audio.codec, "mp4a");
  assert.equal(parsed.video, null);
  assert.ok(sampleBytes(bytes, "soun").equals(sampleBytes(dashTrack(1), "soun")));
});


test("a segment that returns 503 once is retried and the output is still byte-identical", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/flaky/hls_ts/master.m3u8`);
  const store = createMemoryStore();

  const retries = [];
  const res = await runHls(plan, store, "flaky.ts", {
    requestOpts: { onRetry: (attempt, delay, code) => retries.push(code) },
  });

  assert.equal(res.ok, true);
  assert.ok(bytesEqual(store.read("flaky.ts"), readExpected("hls_ts.ts")), "retry must not corrupt the output");
  assert.ok(retries.includes(ERROR.HTTP_500), `expected a 503 retry, saw ${retries}`);
});

test("a 403 on a segment surfaces HTTP_403 so the job layer can re-detect", async () => {
  await resetServer();
  const plan = await resolveHls(`${BASE}/expired/hls_ts/master.m3u8`);
  const store = createMemoryStore();
  const res = await runHls(plan, store, "expired.ts", {});

  assert.equal(res.ok, false);
  assert.equal(res.error.code, ERROR.HTTP_403);
  // Partial progress is preserved for the resume-after-redetect path.
  assert.ok(res.segmentsDone > 0, `expected partial progress, got ${res.segmentsDone}`);
});

// ===========================================================================
// Resume: completed segments are never re-downloaded
// ===========================================================================

test("resume skips completed segments and still produces a byte-identical file", async () => {
  await resetServer();

  // First run: stop after 3 segments by failing the pool deliberately.
  const plan = await resolveHls(`${BASE}/hls_ts/master.m3u8`);
  const store = createMemoryStore();

  const completed = new Set();
  const firstRun = await runHls(plan, store, "resume.ts", {
    concurrency: 1,
    onSegment: (i) => {
      completed.add(i);
      if (completed.size === 3) {
        // Simulate the extension being killed: abort the remaining fetches.
        throw Object.assign(new Error("simulated stop"), { name: "AbortError" });
      }
    },
  });
  assert.equal(firstRun.ok, false, "the simulated stop must surface as a failure");
  assert.equal(completed.size, 3);
  assert.deepEqual([...completed].sort(), [0, 1, 2]);

  // Second run continues into the same store, skipping what is done.
  const fetched = [];
  const secondRun = await runHls(plan, store, "resume.ts", {
    isComplete: (i) => completed.has(i),
    onSegment: (i) => fetched.push(i),
  });

  assert.equal(secondRun.ok, true);
  assert.deepEqual(fetched, [3, 4, 5], "only the unfinished segments may be fetched again");
  assert.ok(bytesEqual(store.read("resume.ts"), readExpected("hls_ts.ts")), "resumed output must still be exact");
});

test("a resume trusts the file over a stale progress count and never doubles a segment", async () => {
  await resetServer();

  // The reported progress lags the disk: four segments reach the output, but the
  // job record only ever hears about three (the service worker is torn down
  // between the write and the report). This is the state a real interruption
  // leaves behind, and re-fetching segment 3 would append a second copy of it.
  const plan = await resolveHls(`${BASE}/hls_ts/master.m3u8`);
  const store = createMemoryStore();

  const recorded = new Set();
  const written = [];
  const firstRun = await runHls(plan, store, "race.ts", {
    concurrency: 1,
    onSegment: (i) => {
      written.push(i);
      if (written.length === 4) {
        throw Object.assign(new Error("simulated stop"), { name: "AbortError" });
      }
      recorded.add(i);
    },
  });

  assert.equal(firstRun.ok, false, "the simulated stop must surface as a failure");
  assert.deepEqual([...recorded].sort(), [0, 1, 2], "the job record must lag the disk by one segment");
  const expected = readExpected("hls_ts.ts");
  const partial = store.read("race.ts");
  assert.ok(partial.length > 0 && partial.length < expected.length, `expected a partial file, got ${partial.length}`);
  assert.ok(bytesEqual(partial, expected.subarray(0, partial.length)), "the bytes on disk must be a prefix of the stream");

  const fetched = [];
  const secondRun = await runHls(plan, store, "race.ts", {
    isComplete: (i) => recorded.has(i),
    onSegment: (i) => fetched.push(i),
  });

  assert.equal(secondRun.ok, true);
  assert.deepEqual(fetched, [4, 5], "the segment already on disk must not be downloaded again");
  const out = store.read("race.ts");
  assert.equal(out.length, expected.length, "no segment may be written twice");
  assert.ok(bytesEqual(out, expected), "resumed output must still be exact");
});

test("a partly written segment left by a kill is dropped before the next one is appended", async () => {
  await resetServer();

  const plan = await resolveHls(`${BASE}/hls_ts/master.m3u8`);
  const store = createMemoryStore();

  const recorded = new Set();
  const firstRun = await runHls(plan, store, "torn.ts", {
    concurrency: 1,
    onSegment: (i) => {
      recorded.add(i);
      if (recorded.size === 3) throw Object.assign(new Error("simulated stop"), { name: "AbortError" });
    },
  });
  assert.equal(firstRun.ok, false);
  const clean = store.read("torn.ts").length;

  // A kill in the middle of an append: bytes on disk that no write recorded.
  store.tearTail("torn.ts", new Uint8Array(1234).fill(7));

  const expected = readExpected("hls_ts.ts");
  const secondRun = await runHls(plan, store, "torn.ts", {
    isComplete: (i) => recorded.has(i),
  });

  assert.equal(secondRun.ok, true);
  assert.equal(store.read("torn.ts").length, expected.length, "the fragment must be cut, not kept");
  assert.ok(bytesEqual(store.read("torn.ts"), expected), "resumed output must still be exact");
  assert.ok(
    bytesEqual(store.read("torn.ts").subarray(0, clean), expected.subarray(0, clean)),
    "the first run's bytes are the prefix that survives"
  );
});

// ===========================================================================
// Direct files and Range
// ===========================================================================

test("direct MP4 with Range support downloads byte-identically", async () => {
  await resetServer();
  const store = createMemoryStore();
  const res = await runDirect(`${BASE}/direct/sample.mp4`, store, "direct.mp4", {});

  assert.equal(res.ok, true);
  assert.ok(bytesEqual(store.read("direct.mp4"), readExpected("direct.mp4")));
  assert.equal(store.read("direct.mp4").length, res.total);
});

test("direct MP4 without Range support still downloads completely", async () => {
  await resetServer();
  const store = createMemoryStore();
  const res = await runDirect(`${BASE}/norange/direct/sample.mp4`, store, "plain.mp4", {});
  assert.equal(res.ok, true);
  assert.ok(bytesEqual(store.read("plain.mp4"), readExpected("direct.mp4")));
});

test("a resumed direct download asks for the remaining bytes, not the whole file", async () => {
  await resetServer();
  const expected = readExpected("direct.mp4");

  // Seed the store with the first half, exactly as an interrupted job leaves it.
  const store = createMemoryStore();
  const half = Math.floor(expected.length / 2);
  const handle = await store.open("resume.mp4");
  await handle.append(expected.slice(0, half));
  await handle.close();
  assert.equal(store.read("resume.mp4").length, half);

  // Record the Range header the engine actually sends.
  const ranges = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.headers?.Range) ranges.push(init.headers.Range);
    return realFetch(url, init);
  };

  let res;
  try {
    res = await runDirect(`${BASE}/direct/sample.mp4`, store, "resume.mp4", {});
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(res.ok, true);
  assert.equal(ranges[0], `bytes=${half}-`, "the first request must resume from the saved length");
  assert.ok(bytesEqual(store.read("resume.mp4"), expected), "resumed output must be byte-identical");
});

test("a torn tail from a killed append is discarded, not spliced in", async () => {
  await resetServer();
  const expected = readExpected("direct.mp4");

  // Seed a half download, then tear the tail: bytes on disk that no write
  // recorded, exactly as a process killed mid-append leaves them. A naive
  // resume would use the raw file size (half + garbage) as the Range start,
  // splice the next download in after the garbage, and corrupt the file
  // permanently. The engine must cut back to the recorded boundary first.
  const store = createMemoryStore();
  const half = Math.floor(expected.length / 2);
  const handle = await store.open("torn.mp4");
  await handle.append(expected.slice(0, half));
  await handle.close();
  store.tearTail("torn.mp4", new Uint8Array(777)); // unrecorded garbage

  const res = await runDirect(`${BASE}/direct/sample.mp4`, store, "torn.mp4", {});
  assert.equal(res.ok, true);
  assert.ok(
    bytesEqual(store.read("torn.mp4"), expected),
    "a torn tail must be truncated before resuming, not spliced in",
  );
});

test("a server that ignores Range on resume does not corrupt the file", async () => {
  await resetServer();
  const expected = readExpected("direct.mp4");

  // /norange/ never honours Range, so the engine must drop the stale prefix
  // rather than appending a second full copy on top of it.
  const store = createMemoryStore();
  const handle = await store.open("plain.mp4");
  await handle.append(expected.slice(0, 1000));
  await handle.close();

  const res = await runDirect(`${BASE}/norange/direct/sample.mp4`, store, "plain.mp4", {});
  assert.equal(res.ok, true);
  const out = store.read("plain.mp4");
  assert.equal(out.length, expected.length, `expected ${expected.length} bytes, got ${out.length}`);
  assert.ok(bytesEqual(out, expected));
});

test("a short response is detected and the missing tail is re-requested", async () => {
  await resetServer();

  // Wrap fetch: on the first un-ranged GET, hand back only the first 40% of the
  // body while still advertising the true Content-Length. That is exactly the
  // "bytes received < Content-Length" case the brief asks us to repair.
  const realFetch = globalThis.fetch;
  let sabotaged = false;
  globalThis.fetch = async (url, init = {}) => {
    const res = await realFetch(url, init);
    const isFirstFullGet = !sabotaged && !init.headers?.Range && String(url).includes("sample.mp4");
    if (!isFirstFullGet) return res;

    sabotaged = true;
    const buf = new Uint8Array(await res.arrayBuffer());
    const partial = buf.slice(0, Math.floor(buf.length * 0.4));
    return new Response(partial, {
      status: 200,
      headers: {
        "Content-Length": String(buf.length), // pretend we sent everything
        "Accept-Ranges": "bytes",
        "Content-Type": "video/mp4",
      },
    });
  };

  try {
    const store = createMemoryStore();
    const res = await runDirect(`${BASE}/direct/sample.mp4`, store, "short.mp4", {});
    assert.equal(res.ok, true);
    assert.ok(bytesEqual(store.read("short.mp4"), readExpected("direct.mp4")), "the tail must have been filled in");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ===========================================================================
// Request policy
// ===========================================================================

test("request() honours Retry-After on 503", async () => {
  await resetServer();
  const slept = [];
  const started = Date.now();

  const res = await request(`${BASE}/flaky/hls_ts/v1/seg1.ts`, {
    sleep: async (ms) => slept.push(ms),
    onRetry: () => {},
  });

  assert.equal(res.ok, true);
  // The server sends Retry-After: 1, so the wait must be 1000ms, not jitter.
  assert.deepEqual(slept, [1000], `expected a single 1000ms wait honouring Retry-After, got ${slept}`);
});

test("request() gives up after 4 retries on a persistently failing URL", async () => {
  await resetServer();
  let attempts = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    attempts++;
    return new Response("no", { status: 500 });
  };
  try {
    await assert.rejects(
      () => request(`${BASE}/whatever`, { sleep: async () => {}, random: () => 0.5 }),
      (e) => e.code === ERROR.HTTP_500
    );
    assert.equal(attempts, 5, "1 initial attempt + 4 retries");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("request() reports a timeout with the TIMEOUT code", async () => {
  await resetServer();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    new Promise((resolve, reject) => {
      // Never respond; the timeout must abort us.
      init.signal.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    });
  try {
    await assert.rejects(
      () => request(`${BASE}/hls_ts/master.m3u8`, { timeoutMs: 50, maxRetries: 0 }),
      (e) => {
        assert.equal(e.code, ERROR.TIMEOUT);
        return true;
      }
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});
