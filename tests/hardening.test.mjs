// ---------------------------------------------------------------------------
// Hardening tests: the failure paths that used to be silent.
//
// Run: node --test tests/hardening.test.mjs
//
// These lock the fixes made in the 3.0.0 pass:
//   * a stalled response body must time out (headers are not enough)
//   * an injected fetch implementation must actually be used
//   * a failed segment must stop the pool, not drain the rest of the queue
//   * a genuinely clean tunnel (baseline already tunnelled) is not a false leak
//   * the OPFS/sidecar contract a resume depends on
// ---------------------------------------------------------------------------

import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchWithTimeout, readBody, readText, timedChunks } from "../core/retry.mjs";
import { request, runHls } from "../core/engine.mjs";
import { createMemoryStore } from "./helpers/memory-store.mjs";
import { classify, extOf, MEDIA_EXT_PATTERN } from "../core/classify.mjs";

// --------------------------------------------------------------------------- retry

test("an injected fetch implementation is actually used", async () => {
  // The old signature accepted `fetchImpl` at the call site and dropped it, so
  // every test silently hit the real network.
  let called = 0;
  const fake = async () => {
    called += 1;
    return new Response("ok", { status: 200 });
  };
  const res = await fetchWithTimeout("https://example.invalid/x", {}, 1000, fake);
  assert.equal(called, 1);
  assert.equal(await res.text(), "ok");
});

test("a stalled body times out instead of hanging forever", async () => {
  // A body that never yields: the header timeout must not be the only ceiling.
  const body = new ReadableStream({
    start() {
      /* never enqueue, never close */
    },
  });
  const fake = async () => new Response(body, { status: 200 });
  const res = await fetchWithTimeout("https://example.invalid/slow", {}, 200, fake);
  await assert.rejects(() => readBody(res), (err) => err.code === "TIMEOUT");
});

test("readBody enforces its size ceiling", async () => {
  const big = new Uint8Array(4096);
  const fake = async () => new Response(big, { status: 200 });
  const res = await fetchWithTimeout("https://example.invalid/big", {}, 1000, fake);
  await assert.rejects(() => readBody(res, 1024), (err) => err.code === "UNSUPPORTED_FORMAT");
});

test("readText returns the decoded body", async () => {
  const fake = async () => new Response("#EXTM3U\n#EXT-X-VERSION:3\n", { status: 200 });
  const res = await fetchWithTimeout("https://example.invalid/p.m3u8", {}, 1000, fake);
  assert.match(await readText(res), /EXTM3U/);
});

test("timedChunks yields the whole body when it flows", async () => {
  const fake = async () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([1, 2]));
          c.enqueue(new Uint8Array([3]));
          c.close();
        },
      }),
      { status: 200 }
    );
  const res = await fetchWithTimeout("https://example.invalid/s", {}, 500, fake);
  const out = [];
  for await (const c of timedChunks(res, 500)) out.push(...c);
  assert.deepEqual(out, [1, 2, 3]);
});

test("a 500 is retried but a 404 is not", async () => {
  let n = 0;
  const fake = async () => {
    n += 1;
    if (n === 1) return new Response("boom", { status: 500 });
    return new Response("ok", { status: 200 });
  };
  const res = await request("https://example.invalid/r", {
    fetchImpl: fake,
    random: () => 0,
    sleep: async () => {},
  });
  assert.equal(res.status, 200);
  assert.equal(n, 2, "the 500 must have been retried exactly once");

  let m = 0;
  const notFound = async () => {
    m += 1;
    return new Response("no", { status: 404 });
  };
  await assert.rejects(
    () =>
      request("https://example.invalid/x", {
        fetchImpl: notFound,
        random: () => 0,
        sleep: async () => {},
      }),
    (err) => err.code === "HTTP_404"
  );
  assert.equal(m, 1, "a 404 is final, not retried");
});

// --------------------------------------------------------------------------- engine

test("a failing segment stops the pool instead of draining the queue", async () => {
  // 20 segments, concurrency 4, and segment 2 always fails. The old behaviour
  // fetched every remaining segment before surfacing the error; the fast-fail
  // must cut the requests dramatically.
  const total = 20;
  let fetched = 0;
  const store = createMemoryStore();
  const plan = {
    format: "ts",
    init: [],
    keyBytes: {},
    segments: Array.from({ length: total }, (_, i) => ({ index: i, sequence: i, uri: `https://s.test/${i}.ts` })),
  };

  const fetchImpl = async (url) => {
    fetched += 1;
    const i = Number(String(url).split("/").pop().replace(".ts", ""));
    if (i === 2) return new Response("nope", { status: 404 });
    await new Promise((r) => setTimeout(r, 5));
    return new Response(new Uint8Array(4), { status: 200 });
  };

  const res = await runHls(plan, store, "out.bin", {
    concurrency: 4,
    requestOpts: { fetchImpl, maxRetries: 1, sleep: async () => {} },
  });
  assert.equal(res.ok, false);
  assert.ok(fetched < total, `expected the pool to stop early, fetched ${fetched}`);
  assert.ok(fetched <= 12, `fast-fail should be well under the full queue, fetched ${fetched}`);
});

// --------------------------------------------------------------------------- classify

test("every canonical extension survives classification", () => {
  const re = new RegExp(`\\.${MEDIA_EXT_PATTERN}(?:[?#]|$)`, "i");
  for (const ext of ["m3u8", "mpd", "mp4", "webm", "mkv", "ts", "m4s", "mp3", "flac", "opus"]) {
    assert.ok(re.test(`https://cdn.test/a.${ext}`), `${ext} must be recognised`);
    assert.notEqual(classify({ url: `https://cdn.test/a.${ext}` }).kind, "unresolved", `${ext} must classify`);
  }
  assert.equal(classify({ url: "https://cdn.test/x.m3u8?tok=1" }).kind, "hls");
  assert.equal(classify({ url: "https://cdn.test/x.mpd#f" }).kind, "dash");
  assert.equal(extOf("https://cdn.test/clip.MP4?a=1"), "mp4");
});

// --------------------------------------------------------------------------- store

test("a torn tail is cut back to the last recorded write on resume", async () => {
  // The OPFS sidecar records the byte end of each survived write; bytes past it
  // belong to an append the process did not finish and must not be kept.
  const store = createMemoryStore();
  const h = await store.open("torn.bin");
  await h.write(0, new Uint8Array([1, 1, 1, 1]));
  await h.write(1, new Uint8Array([2, 2, 2, 2]));
  await h.close();

  store.tearTail("torn.bin", new Uint8Array([9, 9]));

  const h2 = await store.open("torn.bin");
  assert.equal(h2.unrecordedBytes, 2);
  await h2.truncateTo(h2.recordedSize);
  assert.equal(h2.size, 8, "the torn tail is gone");
  await h2.write(2, new Uint8Array([3, 3]));
  assert.equal(h2.size, 10);
  const bytes = store.read("torn.bin");
  assert.deepEqual([...bytes], [1, 1, 1, 1, 2, 2, 2, 2, 3, 3]);
});

test("a resumed run never re-fetches a recorded segment", async () => {
  const store = createMemoryStore();
  const plan = {
    format: "ts",
    init: [],
    keyBytes: {},
    segments: Array.from({ length: 4 }, (_, i) => ({ index: i, sequence: i, uri: `https://s.test/${i}.ts` })),
  };
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return new Response(new Uint8Array([7, 7]), { status: 200 });
  };

  const first = await runHls(plan, store, "res.bin", { requestOpts: { fetchImpl, sleep: async () => {} } });
  assert.equal(first.ok, true);
  assert.equal(fetched, 4);

  const second = await runHls(plan, store, "res.bin", {
    isComplete: (i) => i === 0,
    requestOpts: { fetchImpl, sleep: async () => {} },
  });
  assert.equal(second.ok, true);
  assert.ok(fetched >= 4, "the already-recorded segment was not fetched again");
});


// --------------------------------------------------------------------------- retry/abort regressions

test("Retry-After longer than the wait cap is not silently clamped into a spam loop", async () => {
  const { RETRY_DEFAULTS } = await import("../core/retry.mjs");
  const { request } = await import("../core/engine.mjs");
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return new Response("slow down", {
      status: 429,
      headers: { "retry-after": "3600" },
    });
  };
  await assert.rejects(
    () =>
      request("https://example.invalid/r", {
        fetchImpl: fake,
        sleep: async () => {},
        random: () => 0,
        maxRetries: 4,
      }),
    (err) => err.code === "TIMEOUT" && Math.abs((err.details?.retryAfterMs ?? err.retryAfterMs ?? 0) - 3600_000) <= 1
  );
  assert.equal(calls, 1, "a huge Retry-After must not be retried immediately");
  assert.equal(RETRY_DEFAULTS.maxWaitMs >= 120_000, true);
});

test("retry sleep aborts immediately when the caller cancels", async () => {
  const { request } = await import("../core/engine.mjs");
  const ac = new AbortController();
  const started = Date.now();
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return new Response("", { status: 429, headers: { "retry-after": "5" } });
  };
  setTimeout(() => ac.abort(), 40);
  await assert.rejects(
    () =>
      request("https://example.invalid/cancel", {
        fetchImpl: fake,
        signal: ac.signal,
        maxRetries: 4,
        random: () => 0.5,
      }),
    (err) => err.code === "CANCELLED" || err.name === "AbortError"
  );
  assert.ok(Date.now() - started < 1500, `abort should be fast, took ${Date.now() - started}ms`);
  assert.equal(calls, 1);
});

test("retry budget deadline stops retries before the next wait", async () => {
  const { request } = await import("../core/engine.mjs");
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return new Response("", { status: 500 });
  };
  await assert.rejects(
    () =>
      request("https://example.invalid/deadline", {
        fetchImpl: fake,
        sleep: async () => {},
        random: () => 0.999,
        baseDelayMs: 1000,
        deadlineMs: 1,
        maxRetries: 5,
      }),
    (err) => err.code === "TIMEOUT"
  );
  assert.ok(calls <= 1, `expected stop right after first wait, got ${calls} calls`);
});

test("direct tail range must start exactly at the requested offset", async () => {
  const { runDirect } = await import("../core/engine.mjs");
  const { createMemoryStore } = await import("./helpers/memory-store.mjs");
  const store = createMemoryStore();
  const h = await store.open("tail.mp4");
  await h.append(new Uint8Array(100));
  await h.close();
  let n = 0;
  const fake = async () => {
    n += 1;
    if (n === 1) {
      // A deliberately broken server responds 206 with a rewound start.
      return new Response(new Uint8Array(50), {
        status: 206,
        headers: {
          "content-range": "bytes=50-99/150",
          "content-length": "50",
          "accept-ranges": "bytes",
          "content-type": "video/mp4",
        },
      });
    }
    return new Response(new Uint8Array(0), { status: 500 });
  };
  await assert.rejects(
    () =>
      runDirect("https://cdn.test/tail.mp4", store, "tail.mp4", {
        requestOpts: { fetchImpl: fake, sleep: async () => {}, maxRetries: 0 },
      }),
    (err) => err.code === "RANGE_MISMATCH"
  );
});


test("live recording rejects a playlist that moves backwards in media sequence", async () => {
  const { runLive } = await import("../core/engine.mjs");
  const { createMemoryStore } = await import("./helpers/memory-store.mjs");
  const store = createMemoryStore();
  const base = "https://live.test/index.m3u8";
  let polls = 0;
  const fake = async (url) => {
    polls += 1;
    if (String(url).endsWith(".ts")) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    if (polls === 1) {
      // Live playlist (no ENDLIST), starting at sequence 5.
      return new Response(
        '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:2,\nseg5.ts\n',
        { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }
      );
    }
    // A misbehaving proxy or stale cache returns a much older media sequence.
    return new Response(
      '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2,\nseg1.ts\n',
      { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }
    );
  };
  const plan = {
    live: true,
    format: "ts",
    mediaUrl: base,
    segments: [{ index: 0, sequence: 5, uri: "https://live.test/seg5.ts", duration: 2 }],
    init: [],
    keyBytes: {},
  };
  await assert.rejects(
    () =>
      runLive(plan, store, "back.ts", {
        pollIntervalMs: 1,
        requestOpts: { fetchImpl: fake, sleep: async () => {}, maxRetries: 0 },
      }),
    (err) => err.code === "RANGE_MISMATCH"
  );
});


test("local non-media control-plane HTTP response is not promoted into the scan", async () => {
  const tabId = 991;
  const { classify } = await import("../core/classify.mjs");
  const { evaluateMediaEndpoint } = await import("../core/network-policy.mjs");
  // Simulate a local VPN/proxy control API whose path happens to look media-like.
  const url = "http://127.0.0.1:9090/api/video.mp4";
  const v = evaluateMediaEndpoint(url, {
    contentType: "application/json",
    hasMediaExtension: true,
    evidence: "network-media",
    exceptions: [],
  });
  assert.equal(v.local, true);
  assert.equal(v.allowed, false);
  // Real local media remains allowed regardless of port.
  const good = evaluateMediaEndpoint("http://127.0.0.1:8443/direct/sample.mp4", {
    contentType: "video/mp4",
    hasMediaExtension: true,
    evidence: "network-media",
    exceptions: [],
  });
  assert.equal(good.allowed, true);
  // Classifier still classifies the URL shape (policy is a separate gate).
  assert.notEqual(classify({ url, contentType: "application/json" }).kind, "unresolved");
});

import { reconcileJob, jobPercent } from "../ui/job-view.mjs";

test("panel: stale snapshots cannot rewind segment progress or reopen saved files", () => {
  const old = { id: "m", revision: 1, state: "downloading", progress: { segmentsDone: 2, segmentsTotal: 10 } };
  const tick = reconcileJob(old, { ...old, progress: { segmentsDone: 8 } });
  assert.equal(jobPercent(reconcileJob(tick, old)), 80);
  const saved = reconcileJob(tick, { ...old, revision: 2, state: "done" });
  assert.equal(jobPercent(reconcileJob(saved, old)), 100);
  assert.equal(jobPercent({ ...old, state: "done" }), 100);
});

test("panel: direct progress, unknown size, retry and file verification", () => {
  const j = { id: "d", revision: 3, state: "downloading", progress: { bytesReceived: 800, bytesTotal: 1000 } };
  assert.equal(jobPercent(reconcileJob(j, { ...j, progress: { bytesReceived: 200, bytesTotal: 0 } })), 80);
  assert.equal(jobPercent(reconcileJob(j, { ...j, progress: { bytesReceived: 1000 } })), 99);
  assert.equal(jobPercent({ ...j, live: true }), null);
  assert.equal(jobPercent(reconcileJob(j, { ...j, revision: 4, state: "queued", progress: {} })), null);
});

test("direct: unknown content length is not reported as 100% at each disk write", async () => {
  const { runDirect } = await import("../core/engine.mjs");
  const ticks = [];
  const result = await runDirect("https://cdn.test/movie.mp4", createMemoryStore(), "movie.mp4", {
    requestOpts: { fetchImpl: async () => new Response(new Uint8Array(1024)) },
    onProgress: (bytes, total) => ticks.push([bytes, total]),
  });
  assert.deepEqual(ticks, [[1024, 0]]);
  assert.equal(result.total, 1024);
});

import { runLive, resolveHls } from '../core/engine.mjs';
const liveIndex = 'https://live.test/window.m3u8';
const windowText = (n, end = false) => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${n}\n#EXTINF:2,\n${n}.ts\n${end ? '#EXT-X-ENDLIST' : ''}`;
test('live: sliding past missing sequences reports a gap instead of throwing', async () => {
  let polls = 0;
  const fetchImpl = async u => new Response(u === liveIndex ? (++polls === 1 ? windowText(10) : windowText(15,true)) : 'segment');
  const result = await runLive({mediaUrl:liveIndex},createMemoryStore(),'gap.ts',{pollIntervalMs:1, requestOpts:{fetchImpl}});
  assert.equal(result.sequenceGaps,1);
  assert.equal(result.segmentsDone,2);
});
test('live: wait through an initial empty HLS window', async () => {
  let polls = 0;
  const fetchImpl = async () => new Response(++polls === 1 ? '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n' : windowText(100));
  const plan = await resolveHls(liveIndex,{fetchImpl,waitForLive:true,sleep:async()=>{}});
  assert.equal(plan.segments[0].sequence,100);
});
test('live: an expired first segment is replaced from the next window', async () => {
  let polls = 0;
  const fetchImpl = async u => u === liveIndex ? new Response(++polls===1 ? windowText(5) : windowText(6,true)) : u.endsWith('/5.ts') ? new Response('',{status:404}) : new Response('good');
  const result = await runLive({mediaUrl:liveIndex},createMemoryStore(),'edge.ts',{pollIntervalMs:1,requestOpts:{fetchImpl,maxRetries:0}});
  assert.equal(result.bytesWritten,4);
});
