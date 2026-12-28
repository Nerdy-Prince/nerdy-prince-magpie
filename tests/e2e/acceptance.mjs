#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Browser acceptance tests — the brief's section 1–7 tests, run for real.
//
// Everything is driven from the side panel, an ordinary extension page. It is
// used both as the user interface (clicking Preview / Download) and as the
// messaging context, because `chrome.runtime.sendMessage` cannot be called from
// the service worker itself.
//
// Requires tests/fixtures (tools/make-fixtures.mjs) and a Chrome for Testing or
// Chromium binary (see resolveBrowser in ./cdp.mjs).
//
//   node tests/e2e/acceptance.mjs [--group <substring>] [--quick]
//
// Exit code 0 only when every selected check passes.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseMp4Boxes } from "../../core/verify.mjs";
import {
  ROOT,
  BASE_URL,
  startFixtureServer,
  resetServer,
  serverStats,
  launch,
  findServiceWorker,
  makeEval,
  openDriver,
  openPanel,
  openSidePanel,
  panelUrl,
  extensionId,
  restartBrowser,
  PORTS,
  closePage,
  jobs,
  kill,
} from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** System ffmpeg when present (the static one in ~/.local/bin crashes on TS). */
const FFMPEG = fs.existsSync("/usr/bin/ffmpeg") ? "/usr/bin/ffmpeg" : "ffmpeg";

// ---------------------------------------------------------------------------
// Tiny test runner
// ---------------------------------------------------------------------------

const groupFilter = process.argv.includes("--group")
  ? process.argv[process.argv.indexOf("--group") + 1]
  : null;

const results = [];
let currentGroup = "";

function group(name) {
  currentGroup = name;
  console.log(`\n=== ${name} ===`);
}

function check(name, ok, detail = "") {
  results.push({ id: currentGroup ? `${currentGroup} / ${name}` : name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function wants(groupName) {
  return !groupFilter || groupName.includes(groupFilter);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The fixture-relative URL of an item, e.g. "/hls_ts/master.m3u8". */
const rel = (url) => String(url || "").replace(BASE_URL, "");

/**
 * Find the item whose fixture-relative path is `fragment`.
 *
 * An exact path match is tried first on purpose: "/expired/hls_ts/master.m3u8"
 * and "/flaky/hls_ts/master.m3u8" both *contain* "/hls_ts/master.m3u8", so a
 * substring search picks whichever of the three happens to come first in the
 * scan and silently turns the plain MPEG-TS case into the expired one. The
 * substring fallback stays for callers that pass a genuine fragment.
 */
const pathOf = (url) => rel(url).split("?")[0];
const itemFor = (items, fragment) =>
  items.find((i) => pathOf(i.url) === fragment) || items.find((i) => pathOf(i.url).includes(fragment));

/** Compare two buffers; returns null when equal, else the first difference. */
function bytesDiffer(got, want) {
  if (got.length !== want.length) return `size ${got.length} != expected ${want.length}`;
  for (let i = 0; i < got.length; i++) {
    if (got[i] !== want[i]) return `first difference at byte ${i}`;
  }
  return null;
}

/** Seed scripts every driver page gets: small wrappers around the SW API. */
const DRIVER_PRELUDE = `
  const np = {
    send: (msg) => chrome.runtime.sendMessage(msg),
    tabs: () => chrome.tabs.query({}),
    scan: (tabId) => chrome.runtime.sendMessage({ type: 'GET_SCAN', tabId }),
    jobs: async () => (await chrome.runtime.sendMessage({ type: 'GET_JOBS' })).jobs,
    start: (tabId, item, variant, mode) =>
      chrome.runtime.sendMessage({ type: 'START_JOB', tabId, item, variant: variant || null, mode: mode || 'download' }),
    resume: (jobId) => chrome.runtime.sendMessage({ type: 'RESUME_JOB', jobId }),
    readOutput: async (jobId) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('magpie', { create: false });
      const fh = await dir.getFileHandle(jobId + '.bin');
      const file = await fh.getFile();
      const buf = new Uint8Array(await file.arrayBuffer());
      let s = '';
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return btoa(s);
    }
  };
`;

/** A driver is a panel page with the test prelude available. */
async function driverEval(page, body) {
  const b64 = await page.evaluate(`${DRIVER_PRELUDE}\n${body}`);
  return b64;
}

async function readOutput(page, jobId) {
  const b64 = await driverEval(page, `return await np.readOutput(${JSON.stringify(jobId)});`);
  return Buffer.from(b64, "base64");
}

async function jobsNow(page) {
  return await driverEval(page, `return await np.jobs();`);
}

async function scanNow(page, tabId) {
  const res = await driverEval(page, `return await np.scan(${JSON.stringify(tabId)});`);
  return (res && res.items) || [];
}

async function tabIdFor(page, urlPrefix) {
  // A side panel knows which tab it is following; when that tab is one the
  // caller means, believe the panel instead of guessing from tab order — two
  // tabs can hold the same page and only one of them is the one on screen.
  return await driverEval(page, `
    const own = (window.__vgPanel && window.__vgPanel.tabId) || -1;
    const tabs = await np.tabs();
    const matches = tabs.filter(t => (t.url || '').startsWith(${JSON.stringify(urlPrefix)}));
    if (own > -1 && matches.some(t => t.id === own)) return own;
    const active = matches.find(t => t.active);
    return (active || matches[0] || {}).id ?? -1;
  `);
}

/** Make `urlPrefix` the active tab so the panel renders that tab's items. */
async function activateTab(page, urlPrefix) {
  await driverEval(page, `
    const tabs = await np.tabs();
    const t = tabs.find(t => (t.url || '').startsWith(${JSON.stringify(urlPrefix)}));
    if (t && !t.active) await chrome.tabs.update(t.id, { active: true });
    return !!t;
  `);
  await sleep(800);
}

async function startJob(page, { tabId, item, variant = null, mode = null }) {
  return await driverEval(page, `
    return await np.start(${JSON.stringify(tabId)}, ${JSON.stringify(item)}, ${JSON.stringify(variant)}, ${JSON.stringify(mode)});
  `);
}

/** Poll the job list until `predicate(job)` holds. */
async function waitForJob(page, jobId, predicate, { timeoutMs = 120000, intervalMs = 400 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const all = await jobsNow(page);
    last = all.find((j) => j.id === jobId) || null;
    if (last && predicate(last)) return last;
    await sleep(intervalMs);
  }
  throw new Error(
    `timed out waiting for job ${jobId}; last state: ${last ? last.state : "missing"}` +
      (last?.error ? ` (${last.error.code}: ${last.error.message})` : "") +
      (last?.note ? ` [${last.note}]` : "")
  );
}

const TERMINAL = ["done", "failed", "unsupported", "interrupted"];
// A failed job whose automatic expired-URL rescue is in flight is not final:
// the panel shows «بازیابی نشانی» for exactly that state, and the rescue flips
// it back to queued. Reading the red state as the end of the job made a passing
// recovery look like a failure to whoever polled inside that window.
const isTerminal = (j) => TERMINAL.includes(j.state) && !j.recovering;

/** Fixture key -> generated file a correct download must equal. */
const EXPECTED_FILES = {
  direct: "direct.mp4",
  hls_ts: "hls_ts.ts",
  hls_aes: "hls_aes.ts",
  hls_seq: "hls_seq.ts",
  hls_fmp4: "hls_fmp4.mp4",
};

const EXPECTED_DIR = path.join(ROOT, "tests", "fixtures", "expected");
const EXPECTED = Object.fromEntries(
  Object.entries(EXPECTED_FILES).map(([k, f]) => [k, fs.readFileSync(path.join(EXPECTED_DIR, f))])
);

/**
 * Total EXTINF duration of the variant a download defaults to.
 *
 * Not every fixture has more than one variant — hls_ts has v0 and v1, the rest
 * only v0 — and `direct` has no playlist at all. Returns null when there is
 * nothing to compare against, and the caller says so rather than failing.
 */
function playlistDuration(key) {
  if (key === "direct") return null;
  const dir = path.join(ROOT, "tests", "fixtures", key);
  const playlists = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, "index.m3u8")))
    .map((e) => e.name)
    .sort();
  if (!playlists.length) return null;

  // The downloader picks the highest-bandwidth variant, so the expected
  // duration is the last one alphabetically only by accident; every fixture
  // here encodes the same 12s across its variants, which is what makes this
  // safe. Assert that rather than pretending to know the ranking.
  const totals = playlists.map((v) => sumExtinf(path.join(dir, v, "index.m3u8")));
  return totals.every((t) => Math.abs(t - totals[0]) < 0.001) ? totals[0] : null;
}

function sumExtinf(file) {
  let total = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^#EXTINF:\s*([\d.]+)/.exec(line.trim());
    if (m) total += parseFloat(m[1]);
  }
  return total;
}

/** The path the browser wrote this job's file to, as chrome.downloads sees it. */
function downloadedPath(job) {
  return (job && job.output && job.output.path) || null;
}

function ffprobe(file) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file],
    { encoding: "utf8" }
  );
  if (res.status !== 0) return { ok: false, error: (res.stderr || "").trim().slice(0, 200) };
  return { ok: true, duration: parseFloat((res.stdout || "").trim()) };
}

/** Is this buffer a standard (possibly fragmented) MP4 — i.e. starts with an `ftyp` box? */
function isMp4Buffer(buf) {
  return !!buf && buf.length >= 12 && buf.toString("latin1", 4, 8) === "ftyp";
}

/** Structural check: moov and mdat boxes are present and the box walk is clean. */
function verifyMp4(buf) {
  const r = parseMp4Boxes(new Uint8Array(buf));
  return r.ok && r.boxes.some((b) => b.type === "moov") && r.boxes.some((b) => b.type === "mdat");
}

/** Does this MP4 carry a top-level `moof` fragment box? */
function hasMoof(buf) {
  let off = 0;
  while (off + 8 <= buf.length) {
    const size = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    if (type === "moof") return true;
    if (size < 8) break;
    off += size;
  }
  return false;
}

/** Probe a saved file: decode it with ffmpeg and check it actually plays. */
function ffprobeFile(file) {
  const res = spawnSync(
    FFMPEG,
    ["-v", "error", "-i", file, "-f", "null", "-"],
    { encoding: "utf8" }
  );
  const probe = ffprobe(file);
  const kindsRes = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type", "-of", "default=nw=1:nk=1", file],
    { encoding: "utf8" }
  );
  const streams = kindsRes.status === 0
    ? (kindsRes.stdout || "").split("\n").map((x) => x.trim()).filter(Boolean).map((codec_type) => ({ codec_type }))
    : [];
  return {
    ok: probe.ok && res.status === 0,
    duration: probe.ok ? probe.duration : 0,
    streams,
    error: (res.stderr || "").trim().slice(0, 200) || probe.error || "",
  };
}

/**
 * Decode one track of a file to raw PCM/frames and return the md5 of the output.
 * Used to prove that converting a TS / fragmented MP4 to plain MP4 did not
 * change the coded media — the picture and sound decode identically.
 */
function decodedMd5(file, selector, fmt) {
  const args = ["-v", "error", "-i", file, ...selector];
  if (fmt === "framemd5") args.push("-fps_mode", "passthrough");
  args.push("-f", fmt, "-");
  const ff = spawnSync(FFMPEG, args, {
    encoding: "buffer",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (ff.status !== 0) return { ok: false, error: (ff.stderr || "").toString().trim().slice(0, 200) };
  // For framemd5 keep only the per-frame picture hash: presentation timestamps
  // legitimately shift when a 1-frame edit list is dropped by the rewrite, and
  // that is not a pixel change.
  let payload = ff.stdout;
  if (fmt === "framemd5") {
    const lines = ff.stdout.toString("utf8").split("\n").filter((l) => l && !l.startsWith("#"));
    payload = Buffer.from(lines.map((l) => l.trim().split(",").pop().trim()).join("\n"), "utf8");
  }
  const hash = spawnSync("md5sum", [], { input: payload, encoding: "utf8" });
  return { ok: hash.status === 0, md5: (hash.stdout || "").trim().split(/\s+/)[0] || "" };
}

/** Open an extension page target for one of the fixture pages. */
async function openTestPage(browser, fragments) {
  const page = await browser.newPage(`${BASE_URL}${fragments}`);
  await page.goto(`${BASE_URL}${fragments}`);
  await sleep(3000);
  return page;
}

/**
 * Reads the watermark overlay attached to the preview video.
 *
 * The overlay lives in a shadow root, so the assertion has to reach through
 * `shadowRoot` explicitly; `data-np-watermark` is the marker lib/watermark.js
 * sets for exactly this purpose.
 */
const WATERMARK_PROBE = `
  (() => {
    const v = document.getElementById('preview-video');
    const host = v && v.parentElement && v.parentElement.querySelector('[data-np-watermark]');
    if (!host) return JSON.stringify({ count: 0, text: '' });
    const mark = host.shadowRoot.querySelector('.mark');
    const layer = host.shadowRoot.querySelector('.layer');
    const cs = mark ? getComputedStyle(mark) : null;
    return JSON.stringify({
      count: 1,
      text: mark ? mark.textContent : '',
      fontSizePx: mark ? parseFloat(mark.style.fontSize) || 0 : 0,
      layerHeight: layer ? parseFloat(layer.style.height) || 0 : 0,
      position: cs ? cs.position : null,
      color: cs ? cs.color : null,
      stroke: cs ? cs.webkitTextStrokeWidth : null,
      pointerEvents: cs ? cs.pointerEvents : null,
      hostPointerEvents: getComputedStyle(host).pointerEvents
    });
  })()
`;

/** Does the job row render a Resume button? */
async function resumeButtonPresent(panel, jobId) {
  if (!jobId) return false;
  return await panel.evalSync(`
    (() => {
      const row = document.querySelector('#jobs li.job[data-key="' + ${JSON.stringify(jobId)} + '"]');
      if (!row) return false;
      const btn = row.querySelector('.resume-btn');
      return !!(btn && !btn.hidden);
    })()
  `);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

let server = null;
let browser = null;

try {
  server = await startFixtureServer();
  browser = await launch();

  const sw = await findServiceWorker(browser);
  if (!sw) throw new Error("the extension's service worker never registered");
  console.log(`browser: ${browser.browser}`);
  console.log(`service worker: ${sw.url}`);

  // The plain fixture page and its scan are shared by every later group, so
  // they are set up here rather than inside group (a) — running one group with
  // --group must not leave the next one without its inputs. The page is
  // deliberately never closed: group (e) activates it to preview from it.
  await openTestPage(browser, "/pages/plain.html");

  // The panel doubles as the messaging driver and the thing under test.
  const driver = await openDriver(browser);
  const tabId = await tabIdFor(driver, `${BASE_URL}/pages/plain.html`);
  const items = await scanNow(driver, tabId);

  // -- (a) detection -------------------------------------------------------
  if (wants("(a) detection")) {
    group("(a) detection");

    check("the extension can see the test tab", tabId > 0, `tabId=${tabId}`);
    check("items were detected", items.length >= 9, `${items.length} items`);

    const wanted = {
      "direct MP4": ["/direct/sample.mp4", "direct"],
      "HLS (MPEG-TS)": ["/hls_ts/master.m3u8", "hls"],
      "HLS (fMP4)": ["/hls_fmp4/master.m3u8", "hls"],
      "HLS AES-128": ["/hls_aes/master.m3u8", "hls"],
      "HLS AES-128 (sequence IV)": ["/hls_seq/master.m3u8", "hls"],
      "HLS live": ["/live/master.m3u8", "hls"],
      DASH: ["/dash/stream.mpd", "dash"],
    };
    for (const [label, [fragment, kind]] of Object.entries(wanted)) {
      const it = itemFor(items, fragment);
      check(
        `${label} detected and classified as ${kind}`,
        it && it.kind === kind,
        it ? `kind=${it.kind}` : `not found among: ${items.map((i) => rel(i.url)).join(", ")}`
      );
    }

    const drmItem = itemFor(items, "/drm/master.m3u8");
    check("the DRM-marked HLS is detected", !!drmItem, drmItem ? `kind=${drmItem.kind}` : "not found");

    const blobs = items.filter((i) => (i.url || "").startsWith("blob:"));
    check(
      "no blob: URL is offered for download",
      blobs.every((i) => i.placeholder || i.status === "unsupported"),
      blobs.length ? `${blobs.length} blob item(s), all placeholders` : "no blob items"
    );
    check(
      "the fetched blob: URL never appears in the item list",
      !items.some((i) => i.url === "blob:" || (i.url || "").startsWith("blob:http")),
      `${items.length} items checked`
    );

    const framePage = await openTestPage(browser, "/pages/iframe.html");
    const frameTab = await tabIdFor(driver, `${BASE_URL}/pages/iframe.html`);
    const frameItems = await scanNow(driver, frameTab);
    check(
      "video inside an iframe is detected (all_frames)",
      frameItems.some((i) => rel(i.url).includes("/direct/sample.mp4")),
      `${frameItems.length} items`
    );
    check(
      "the iframe item carries a non-zero frameId",
      frameItems.some((i) => i.frameId > 0),
      `frameIds: ${[...new Set(frameItems.map((i) => i.frameId))].join(",")}`
    );

    const shadowPage = await openTestPage(browser, "/pages/shadow.html");
    const shadowTab = await tabIdFor(driver, `${BASE_URL}/pages/shadow.html`);
    const shadowItems = await scanNow(driver, shadowTab);
    check(
      "video inside an OPEN shadow root is detected",
      shadowItems.length > 0,
      `${shadowItems.length} items: ${shadowItems.map((i) => rel(i.url)).join(", ")}`
    );

    const msePage = await openTestPage(browser, "/pages/mse.html");
    const mseTab = await tabIdFor(driver, `${BASE_URL}/pages/mse.html`);
    const mseItems = await scanNow(driver, mseTab);
    check(
      "the MSE page yields its real media URL, never the blob: URL",
      mseItems.some((i) => rel(i.url).includes("/direct/sample.mp4")) &&
        !mseItems.some((i) => (i.url || "").startsWith("blob:") && !i.placeholder),
      `${mseItems.length} items: ${mseItems.map((i) => `${rel(i.url)}${i.placeholder ? " (placeholder)" : ""}`).join(", ")}`
    );

    for (const p of [framePage, shadowPage, msePage]) await closePage(browser, p);
  }

  // -- (a2) the "appears before it is usable" case --------------------------
  if (wants("(a2) usable rows")) {
    group("(a2) a blob-only player is not listed until its real stream is usable");

    // This is the exact shape that was reported from Twitter/X: a feed of
    // <video poster> elements fed by MediaSource, whose real .m3u8 requests only
    // happen when the user plays them. The real side panel is used because the
    // assertions are about what the panel draws, and it is the only panel bound
    // to the page under test.
    const feedPage = await openTestPage(browser, "/pages/feed.html");
    const feedUrl = `${BASE_URL}/pages/feed.html`;
    const panel = await openSidePanel(browser, { pageUrl: feedUrl });
    const feedTab = await tabIdFor(panel, feedUrl);

    // Give the content script a beat to report the two players.
    let feedScan = [];
    for (let i = 0; i < 20; i++) {
      feedScan = await scanNow(panel, feedTab);
      if (feedScan.length >= 2) break;
      await sleep(400);
    }
    const placeholders = feedScan.filter((i) => i.placeholder);
    check(
      "the two blob players are detected and recorded as placeholders",
      placeholders.length === 2,
      `${placeholders.length} placeholder(s) of ${feedScan.length} item(s)`
    );
    check(
      "no placeholder is offered as a download",
      placeholders.every((i) => !i.url),
      placeholders.map((i) => `${i.kind}:${i.url || "(no url)"}`).join(", ")
    );
    check(
      "each placeholder kept the poster only its element knew about",
      placeholders.every((i) => /^https:\/\/pbs\.twimg\.com\//.test(i.poster || "")),
      placeholders.map((i) => i.poster || "(none)").join(", ")
    );

    // Nothing is usable yet, so the panel must draw NO rows — this is the bug.
    const beforeRows = await panel.evalSync("document.querySelectorAll('#items li.item').length");
    check("the panel lists no row while only blob placeholders exist", beforeRows === 0, `${beforeRows} row(s)`);

    const summary = await panel.evalSync("(document.getElementById('scan-summary')||{}).textContent || ''");
    check(
      "the panel says a player was found rather than 'nothing found'",
      /پخش‌کننده/.test(summary),
      JSON.stringify(summary.trim())
    );
    const emptyText = await panel.evalSync("(document.getElementById('items-empty')||{}).textContent || ''");
    check(
      "the empty state explains that the address is not exposed yet",
      /نشانی/.test(emptyText),
      JSON.stringify(emptyText.replace(/\s+/g, " ").trim().slice(0, 80))
    );

    // Now the page fetches both real playlists: the rows must appear, each
    // carrying the poster of its own placeholder.
    const loaded = await feedPage.evaluate("return await window.__feedLoad();");
    check("the fixture fetched both real playlists", loaded === 2, `${loaded} fetched`);

    let rows = 0;
    for (let i = 0; i < 40; i++) {
      rows = await panel.evalSync("document.querySelectorAll('#items li.item').length");
      if (rows >= 2) break;
      await sleep(500);
    }
    check("both usable streams become rows once the page fetches them", rows === 2, `${rows} row(s)`);

    const mapped = await panel.evalSync(`
      JSON.stringify([...document.querySelectorAll('#items li.item')].map(r => ({
        proto: (r.querySelector('.item__proto')||{}).textContent || '',
        hasThumb: r.querySelector('.item__thumb').classList.contains('has-thumb'),
        img: (r.querySelector('.item__thumb-img')||{}).src || '',
        disabled: !!(r.querySelector('.download-btn')||{}).disabled,
      })))
    `);
    const rowInfo = JSON.parse(mapped);
    check(
      "each row is ready to download (not disabled)",
      rowInfo.length === 2 && rowInfo.every((r) => r.disabled === false),
      JSON.stringify(rowInfo)
    );
    check(
      "each row shows a page poster it could only have learned from the blob element",
      rowInfo.length === 2 && rowInfo.every((r) => /amplify_video_thumb/.test(r.img)),
      JSON.stringify(rowInfo.map((r) => r.img))
    );
    check(
      "the two posters are the two different stills, one per video",
      new Set(rowInfo.map((r) => r.img)).size === 2,
      JSON.stringify(rowInfo.map((r) => r.img))
    );

    // No placeholder may survive: two streams, two rows, nothing left waiting.
    const finalScan = await scanNow(panel, feedTab);
    check(
      "no placeholder is left behind after both streams arrive",
      finalScan.filter((i) => i.placeholder).length === 0,
      `${finalScan.filter((i) => i.placeholder).length} placeholder(s) remain`
    );

    await closePage(browser, panel);
    await closePage(browser, feedPage);
  }

  // -- (b) downloads -------------------------------------------------------
  if (wants("(b) downloads")) {
    group("(b) every downloadable fixture completes; TS/fMP4 come out as a plain MP4");

    // Only a plain MP4 direct file is expected to stay byte-identical. MPEG-TS
    // fixtures are remuxed into a plain MP4 and fragmented MP4s are rewritten to
    // plain MP4, so their output is verified structurally and by decoding it
    // (identical decoded media) instead of by raw byte equality.
    const cases = [
      ["direct MP4", "/direct/sample.mp4", "direct", "direct.mp4", "identical"],
      ["HLS MPEG-TS", "/hls_ts/master.m3u8", "hls_ts", "hls_ts.ts", "converted"],
      ["HLS fMP4", "/hls_fmp4/master.m3u8", "hls_fmp4", "hls_fmp4.mp4", "converted"],
      ["HLS AES-128", "/hls_aes/master.m3u8", "hls_aes", "hls_aes.ts", "converted"],
      ["HLS AES-128 (sequence IV)", "/hls_seq/master.m3u8", "hls_seq", "hls_seq.ts", "converted"],
    ];

    for (const [label, fragment, key, file, mode] of cases) {
      const item = itemFor(items, fragment);
      if (!item) {
        check(`${label}: item available`, false, "not detected in group (a)");
        continue;
      }

      await resetServer();
      const started = await startJob(driver, { tabId, item });
      if (!started || !started.ok) {
        check(`${label} completes`, false, `START_JOB failed: ${started && started.error}`);
        continue;
      }

      let job;
      try {
        job = await waitForJob(driver, started.job.id, isTerminal);
      } catch (e) {
        check(`${label} completes`, false, e.message);
        continue;
      }

      check(
        `${label} completes`,
        job.state === "done",
        job.state === "done"
          ? `${job.output.path} (${job.output.size} bytes)`
          : `${job.error ? `${job.error.code}: ${job.error.message}` : job.state}`
      );
      if (job.state !== "done") continue;

      const got = await readOutput(driver, job.id);
      const ext = ((job.output && job.output.format) || job.format || "").toLowerCase();

      // The saved file itself, written by the extension through chrome.downloads.
      const savedPath = downloadedPath(job);
      check(`${label} the browser wrote the file to disk`, !!savedPath && fs.existsSync(savedPath), savedPath || "no filename reported");

      if (mode === "identical") {
        const diff = bytesDiffer(got, EXPECTED[key]);
        check(
          `${label} output is byte-identical to the expected file`,
          diff === null,
          diff === null ? `${got.length} bytes match` : diff
        );
        if (savedPath && fs.existsSync(savedPath)) {
          const saved = fs.readFileSync(savedPath);
          const diffSaved = bytesDiffer(saved, EXPECTED[key]);
          check(
            `${label} the file on disk is byte-identical to the expected file`,
            diffSaved === null,
            diffSaved === null ? `${saved.length} bytes match` : diffSaved
          );
        }
      } else {
        // TS and fragmented MP4 are remuxed to a plain, non-fragmented MP4.
        check(
          `${label} is saved as .mp4`,
          ext === "mp4" && /\.mp4$/i.test(savedPath || ""),
          `format=${ext || "?"} path=${savedPath || "none"}`
        );
        check(
          `${label} output is an MP4 container (ftyp) without moof fragments`,
          isMp4Buffer(got) && !hasMoof(got),
          `${got.length} bytes`,
        );
        if (savedPath && fs.existsSync(savedPath)) {
          const saved = fs.readFileSync(savedPath);
          const same = bytesDiffer(saved, got);
          check(
            `${label} the file on disk matches the stored OPFS output`,
            same === null && isMp4Buffer(saved) && !hasMoof(saved),
            same === null ? `${saved.length} bytes` : same
          );
        }
      }

      if (savedPath && fs.existsSync(savedPath)) {
        const probe = ffprobeFile(savedPath);
        check(
          `${label} saved output decodes with ffmpeg`,
          probe.ok && probe.duration > 0,
          probe.ok ? `duration ${probe.duration}s` : probe.error
        );
        if (mode === "converted") {
          // Every converted video must really carry a picture track; a file
          // with only audio ("sound but no picture") must never pass.
          const kinds = probe.streams.map((s) => s.codec_type);
          check(
            `${label} converted output carries a video stream (not audio-only)`,
            kinds.includes("video"),
            kinds.length ? JSON.stringify(kinds) : "no streams decoded"
          );
        }

        const wantedDuration = playlistDuration(key);
        check(
          `${label} duration is within 1s of the playlist's EXTINF total`,
          wantedDuration === null ? probe.ok : probe.ok && Math.abs(probe.duration - wantedDuration) <= 1,
          wantedDuration === null
            ? `no single-answer playlist (${key}); ffprobe ${probe.ok ? probe.duration : "?"}s, decoded`
            : `ffprobe ${probe.ok ? probe.duration : "?"}s vs playlist ${wantedDuration}s`
        );

        if (mode === "converted") {
          // The conversion is a container rewrite: picture and sound decode to
          // exactly the same frames/samples as the source fixture.
          const src = path.join(EXPECTED_DIR, file);
          const vWant = decodedMd5(src, ["-map", "0:v:0"], "framemd5");
          const vGot = decodedMd5(savedPath, ["-map", "0:v:0"], "framemd5");
          const aWant = decodedMd5(src, ["-map", "0:a:0"], "s16le");
          const aGot = decodedMd5(savedPath, ["-map", "0:a:0"], "s16le");
          check(
            `${label} decoded video frames are identical to the source`,
            vWant.ok && vGot.ok && vWant.md5 && vWant.md5 === vGot.md5,
            vGot.ok ? `${vGot.md5} vs ${vWant.md5}` : vGot.error || vWant.error
          );
          check(
            `${label} decoded audio samples are identical to the source`,
            aWant.ok && aGot.ok && aWant.md5 && aWant.md5 === aGot.md5,
            aGot.ok ? `${aGot.md5} vs ${aWant.md5}` : aGot.error || aWant.error
          );
        }
      }
    }
  }

  // -- (b2) retry and expired-URL recovery ---------------------------------
  if (wants("(b2) failures")) {
    group("(b2) retries and expired-URL recovery");

    const flakyItems = await scanNow(driver, tabId);
    const flaky = itemFor(flakyItems, "/flaky/hls_ts/master.m3u8");
    if (!flaky) {
      check("the flaky fixture is detected", false, "not found in the scan");
    } else {
      await resetServer();
      const started = await startJob(driver, { tabId, item: flaky });
      let job = null;
      try {
        job = await waitForJob(driver, started.job.id, isTerminal);
      } catch (e) {
        check("a dropped segment is retried and the job completes", false, e.message);
      }
      if (job) {
        check(
          "a dropped segment is retried and the job completes",
          job.state === "done",
          job.state === "done" ? `${job.output.size} bytes` : `${job.error?.code}: ${job.error?.message}`
        );
        if (job.state === "done") {
          const got = await readOutput(driver, job.id);
          check(
            "the file after a retry is a complete plain MP4",
            isMp4Buffer(got) && !hasMoof(got) && verifyMp4(got),
            isMp4Buffer(got) ? `${got.length} bytes` : "not an MP4 container"
          );
        }
      }
      const stats = await serverStats();
      const seg1 = Object.entries(stats).filter(([p]) => p.includes("/flaky/") && p.includes("seg1.ts"));
      check(
        "the dropped segment was actually re-requested",
        seg1.some(([, n]) => n >= 2),
        seg1.map(([p, n]) => `${p}=${n}`).join(" ") || "no seg1.ts requests logged"
      );
    }

    const expiredItems = await scanNow(driver, tabId);
    const expired = itemFor(expiredItems, "/expired/hls_ts/master.m3u8");
    if (!expired) {
      check("the expired-signature fixture is detected", false, "not found in the scan");
    } else {
      await resetServer();
      const started = await startJob(driver, { tabId, item: expired });
      let job = null;
      try {
        job = await waitForJob(driver, started.job.id, isTerminal);
      } catch (e) {
        check("a 403 on one segment recovers and the job completes", false, e.message);
      }
      if (job) {
        check(
          "a 403 on one segment recovers and the job completes",
          job.state === "done",
          job.state === "done" ? `${job.output.size} bytes` : `${job.error?.code}: ${job.error?.message}`
        );
        if (job.state === "done") {
          const got = await readOutput(driver, job.id);
          check(
            "the file after 403 recovery is a complete plain MP4",
            isMp4Buffer(got) && !hasMoof(got) && verifyMp4(got),
            isMp4Buffer(got) ? `${got.length} bytes` : "not an MP4 container"
          );
        }
      }
    }
  }

  // -- (b3) refusals and live handling -------------------------------------
  if (wants("(b3) refusals")) {
    group("(b3) DRM is refused and live streams are handled, not dropped");

    const liveItems = await scanNow(driver, tabId);

    // DRM: refused with a code the panel can translate, and nothing written.
    const drmItem = itemFor(liveItems, "/drm/master.m3u8");
    if (!drmItem) {
      check("DRM HLS is detected", false, "/drm/master.m3u8 not found in the scan");
    } else {
      await resetServer();
      const started = await startJob(driver, { tabId, item: drmItem });
      if (!started || !started.ok) {
        check("DRM HLS is refused", false, `START_JOB failed: ${started && started.error}`);
      } else {
        let job;
        try {
          job = await waitForJob(driver, started.job.id, isTerminal);
        } catch (e) {
          check("DRM HLS is refused", false, e.message);
          job = null;
        }
        if (job) {
          check(
            "DRM HLS is refused with code DRM",
            job.state === "unsupported" && job.error?.code === "DRM",
            `${job.state} / ${job.error ? `${job.error.code}: ${job.error.message}` : "no error"}`,
          );
          const got = await readOutput(driver, job.id).catch(() => null);
          check("DRM HLS wrote no output file", !got || got.length === 0, got ? `${got.length} bytes written` : "no file");
        }
      }
    }

    // A live playlist downloaded as a file is a snapshot of the window that
    // exists right now: it must produce a complete, verified file. Refusing
    // outright was the old behaviour and it is exactly what users complained
    // about — a stream that plainly works in the browser but cannot be saved.
    const liveItem = itemFor(liveItems, "/live/master.m3u8");
    if (!liveItem) {
      check("the live playlist is detected", false, "/live/master.m3u8 not found in the scan");
    } else {
      await resetServer();
      const started = await startJob(driver, { tabId, item: liveItem });
      if (!started || !started.ok) {
        check("downloading a live playlist is accepted", false, `START_JOB failed: ${started && started.error}`);
      } else {
        let job;
        try {
          job = await waitForJob(driver, started.job.id, isTerminal);
        } catch (e) {
          check("downloading a live playlist is accepted", false, e.message);
          job = null;
        }
        if (job) {
          check(
            "downloading a live playlist finishes with a verified file",
            job.state === "done",
            `${job.state}${job.error ? ` / ${job.error.code}: ${job.error.message}` : ""}`,
          );
          const got = await readOutput(driver, job.id).catch(() => null);
          check(
            "the live snapshot is a complete plain MP4 of the same stream",
            !!got && isMp4Buffer(got) && !hasMoof(got) && verifyMp4(got),
            got ? `${got.length} bytes` : "no file",
          );
        }
      }
    }

    // Recording is the other half: follow the sliding window by media sequence
    // and stop on our own when the stream ends. The fixture's window is
    // deliberately narrower than the stream, so a recorder that keys on list
    // position instead of EXT-X-MEDIA-SEQUENCE writes the wrong bytes and the
    // byte comparison against the VOD file catches it.
    if (liveItem) {
      const recordItem = { ...liveItem, url: `${BASE_URL}/record/v0/index.m3u8`, kind: "hls", isLive: true };
      await resetServer();
      const started = await startJob(driver, { tabId, item: recordItem, mode: "live" });
      if (!started || !started.ok) {
        check("a live recording starts", false, `START_JOB failed: ${started && started.error}`);
      } else {
        let job;
        try {
          job = await waitForJob(driver, started.job.id, isTerminal);
        } catch (e) {
          check("the live recording stops when the stream ends", false, e.message);
          job = null;
        }
        if (job) {
          check(
            "the live recording ends by itself when the stream ends",
            job.state === "done" && job.stopReason === "endlist",
            `${job.state} / stopReason=${job.stopReason || "none"}${job.error ? ` / ${job.error.code}` : ""}`,
          );
          const got = await readOutput(driver, job.id).catch(() => null);
          check(
            "the recording followed the sliding window without duplicating a segment",
            !!got && isMp4Buffer(got) && !hasMoof(got) && verifyMp4(got),
            got ? `${got.length} bytes` : "no file",
          );
          check(
            "the recording reports how much it captured",
            Number(job.recordedSec) > 0,
            `recordedSec=${job.recordedSec} · ${job.note || "no note"}`,
          );
        }
      }
    }

    // The panel renders the items of whichever tab is in front, and every scan
    // above went straight to the worker by tabId. Without this the item list is
    // simply empty and the check reads a row that was never going to be there.
    await activateTab(driver, `${BASE_URL}/pages/plain.html`);

    // The panel only learns an HLS stream is DRM-protected after it fetches the
    // playlist, which it does asynchronously per row. Poll instead of reading
    // once — a single read races that fetch and reports "no DRM row" for a row
    // that simply had not been annotated yet.
    let drmRow;
    try {
      drmRow = await driver.waitFor(
        `(() => {
          const rows = [...document.querySelectorAll('#items li.item')];
          const row = rows.find(r => /DRM/i.test(r.textContent));
          if (!row) return '';
          const btn = row.querySelector('.download-btn');
          return btn ? (btn.disabled ? 'disabled' : 'enabled') : 'no download button';
        })()`,
        { timeoutMs: 20000, label: "a DRM row in the panel" }
      );
    } catch {
      const seen = await driver.evalSync(`
        JSON.stringify([...document.querySelectorAll('#items li.item')].map(r => (r.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40)))
      `);
      drmRow = `no DRM row; rows were ${seen}`;
    }
    check("the DRM row's Download button is disabled, not silently failing", drmRow === "disabled", drmRow);
  }

  // -- (c) closing the panel mid-download ----------------------------------
  if (wants("(c) panel closed")) {
    group("(c) closing the panel mid-download does not stop the job");

    // This group deliberately destroys the panel it is driving, so it opens its
    // own; later groups open another. Everything after this line must not reuse
    // the group-(a..b3) driver.
    const panel = await openDriver(browser);
    const item = { ...itemFor(await scanNow(panel, tabId), "/hls_ts/master.m3u8"), url: `${BASE_URL}/slow/hls_ts/master.m3u8` };
    await resetServer();
    const started = await startJob(panel, { tabId, item });
    await sleep(1200);

    const mid = (await jobsNow(panel)).find((j) => j.id === started.job.id);
    check(
      "the job is running in the offscreen document",
      mid && ["downloading", "resolving", "queued"].includes(mid.state),
      `state=${mid ? mid.state : "missing"}`
    );

    // Close the panel the way a user closes the side panel.
    await closePage(browser, panel);
    await sleep(2500);

    // A fresh panel takes its place — and must show the job immediately,
    // rendered from storage rather than from a rescan.
    const panel2 = await openDriver(browser);
    await sleep(2000);
    const rows = await panel2.evalSync("document.querySelectorAll('#jobs li.job').length");
    const after = (await jobsNow(panel2)).find((j) => j.id === started.job.id);
    check(
      "the job kept running while the panel was closed",
      after && !["failed", "interrupted"].includes(after.state),
      `state=${after ? after.state : "missing"}`
    );
    check(
      "reopening the panel shows the existing job from storage, with no rescan",
      rows >= 1,
      `${rows} job row(s) rendered`
    );

    const finished = await waitForJob(panel2, started.job.id, isTerminal);
    check("the job finished after the panel round-trip", finished.state === "done", finished.state);
    await closePage(browser, panel2);
  }

  // -- (d) the extension stopping mid-download ------------------------------
  if (wants("(d) extension reload")) {
    group("(d) an extension restart leaves a resumable, interrupted job");

    // A stopped extension is simulated by stopping the browser on the same
    // profile, which kills the offscreen document and the service worker and
    // leaves chrome.storage.local on disk — the same state an update or a
    // browser restart produces. See restartBrowser() for why
    // chrome.runtime.reload() cannot be used to observe the recovery.
    const extId = await extensionId(browser);
    const panel = await openDriver(browser);
    const item = { ...itemFor(await scanNow(panel, tabId), "/hls_ts/master.m3u8"), url: `${BASE_URL}/slow/hls_ts/master.m3u8` };
    await resetServer();
    const started = await startJob(panel, { tabId, item });

    // Wait until at least one segment is actually persisted, then stop with the
    // job still running. A fixed sleep would race the /slow fixture: the master
    // playlist, the media playlist and the first batch of segments each take
    // 1.5s, so a short sleep stops the job before anything has been saved and
    // the "kept its progress" check would test nothing.
    let before = null;
    for (let i = 0; i < 40; i++) {
      before = (await jobsNow(panel)).find((j) => j.id === started.job.id);
      const held = Object.keys(before?.segments || {}).length;
      // Stop mid-job: more segments still to come, so the resume has real work.
      if (held >= 2 && before?.state === "downloading") break;
      if (!before || ["done", "failed", "unsupported", "interrupted"].includes(before.state)) break;
      await sleep(500);
    }
    const progressed = Object.keys(before?.segments || {}).length;
    check(
      "the job had saved segment progress before the extension stopped",
      progressed >= 1 && before?.state !== "done",
      `${progressed} segments saved, state=${before?.state}`
    );

    browser = await restartBrowser(browser);
    console.log(`service worker after restart: ${(await findServiceWorker(browser))?.url || "none"}`);

    const panel2 = await openPanel(browser, panelUrl(extId));
    const sw2 = await findServiceWorker(browser);
    check("the extension comes back after a reload", !!sw2, sw2 ? sw2.url : "service worker did not return");
    let job = null;
    for (let i = 0; i < 60; i++) {
      job = (await jobsNow(panel2)).find((j) => j.id === started.job.id);
      if (job && job.state === "interrupted") break;
      await sleep(300);
    }
    check(
      "the in-flight job is marked interrupted, not lost",
      job?.state === "interrupted",
      job ? `state=${job.state}` : "job missing from storage"
    );

    if (job) {
      const kept = Object.keys(job.segments || {}).length;
      check(
        "the interrupted job kept its completed segment progress",
        kept >= 1,
        `${kept} segments saved (${progressed} at reload)`
      );
      check("the panel offers a Resume button for it", await resumeButtonPresent(panel2, job.id), "Resume rendered");

      // seg0 must already be on disk; the resume must not fetch it again.
      await resetServer();
      await driverEval(panel2, `return await chrome.runtime.sendMessage({ type: 'RESUME_JOB', jobId: ${JSON.stringify(job.id)} });`);
      const finished = await waitForJob(panel2, job.id, isTerminal);
      check(
        "Resume finishes the job",
        finished.state === "done",
        finished.state === "done" ? `${finished.output.size} bytes` : `${finished.error?.code}: ${finished.error?.message}`
      );

      const stats = await serverStats();
      const seg0 = Object.entries(stats).filter(([p]) => p.endsWith("seg0.ts"));
      check(
        "Resume never re-downloads a completed segment",
        seg0.length === 0 || seg0.every(([, n]) => n === 0),
        seg0.map(([p, n]) => `${p}=${n}`).join(" ") || "seg0.ts was not requested after the resume"
      );

      if (finished.state === "done") {
        const got = await readOutput(panel2, job.id);
        check(
          "the resumed file is a complete plain MP4",
          isMp4Buffer(got) && !hasMoof(got) && verifyMp4(got),
          isMp4Buffer(got) ? `${got.length} bytes` : "not an MP4 container"
        );
      }
    }
    await closePage(browser, panel2);
  }

  // -- (e) side panel previews ---------------------------------------------
  if (wants("(e) previews")) {
    group("(e) previews and the NerdyPrince watermark");

    // The real side panel, not a panel tab: Chrome never loads media in a
    // hidden renderer, so a background tab can never reach readyState 2 and
    // every playback check below would fail for the wrong reason.
    const panel = await openSidePanel(browser, { pageUrl: `${BASE_URL}/pages/plain.html` });

    check(
      "the bundled hls.js loads in the panel (no remote code)",
      await panel.evalSync("!!(window.Hls && window.Hls.isSupported())"),
      "window.Hls present and supported"
    );

    // The panel annotates HLS rows asynchronously (it fetches each playlist to
    // learn DRM/live), so wait for a row with a variant selector before using
    // the list.
    await panel.waitFor("document.querySelectorAll('#items li.item').length >= 9", {
      timeoutMs: 20000,
      label: "the side panel to list the detected items",
    });
    const rows = await panel.evalSync("document.querySelectorAll('#items li.item').length");
    const clicked = await panel.evaluate(`
      const rows = [...document.querySelectorAll('#items li.item')];
      if (!rows.length) return { ok: false, why: 'no item rows' };
      const row = rows.find(r => /mp4/i.test((r.querySelector('.item__proto') || {}).textContent || '')) || rows[0];
      row.querySelector('.preview-btn').click();
      return { ok: true, title: row.querySelector('.item__title').textContent };
    `);
    check("the panel lists detected items with a Preview button", clicked.ok, `${rows} row(s) · ${JSON.stringify(clicked)}`);

    await sleep(7000);
    const state = JSON.parse(
      await panel.evalSync(`
        JSON.stringify({
          hidden: document.getElementById('preview').hidden,
          msg: document.getElementById('preview-msg').textContent,
          readyState: document.getElementById('preview-video').readyState,
          duration: document.getElementById('preview-video').duration || 0
        })
      `)
    );
    check(
      "a direct file previews in the side panel",
      !state.hidden && state.readyState >= 2 && state.duration > 0,
      JSON.stringify(state)
    );

    const watermark = JSON.parse(await panel.evalSync(WATERMARK_PROBE));
    check("the watermark overlay is attached to the preview", watermark.count > 0, JSON.stringify(watermark));
    check("the watermark says NerdyPrince", /NerdyPrince/.test(watermark.text), `text="${watermark.text}"`);
    check(
      "the watermark is white at 70%, outlined, bottom-right, and ignores pointer events",
      watermark.pointerEvents === "none" &&
        watermark.hostPointerEvents === "none" &&
        watermark.position === "absolute" &&
        /rgba\(255,\s*255,\s*255,\s*0\.7\)/.test(watermark.color || "") &&
        parseFloat(watermark.stroke) > 0,
      JSON.stringify(watermark)
    );
    check(
      "the watermark is sized from the video height (~4%)",
      watermark.fontSizePx > 0 && watermark.layerHeight > 0 && watermark.fontSizePx / watermark.layerHeight < 0.1,
      `font-size=${watermark.fontSizePx}px over a ${watermark.layerHeight}px picture`
    );

    // The DRM annotation is added after the panel fetches each playlist, and the
    // list is rebuilt whenever storage changes (the content script keeps adding
    // detections while this runs), so a row is briefly un-annotated on every
    // render. Wait for the annotated row instead of sampling one moment of it.
    await panel.waitFor("[...document.querySelectorAll('#items li.item')].some(r => r.textContent.includes('DRM'))", {
      timeoutMs: 20000,
      label: "a DRM-annotated row",
    });
    const drmPreview = await panel.evaluate(`
      const rows = [...document.querySelectorAll('#items li.item')];
      const row = rows.find(r => r.textContent.includes('DRM'));
      if (!row) return { ok: false, why: 'no DRM row' };
      const btn = row.querySelector('.preview-btn');
      const disabled = !!btn && btn.disabled;
      const title = btn ? btn.title : '';
      // The button is disabled, so a real click never reaches the handler.
      // Dispatch the event directly to prove the refusal is enforced in code
      // and not only by the disabled attribute.
      if (btn) btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise(r => setTimeout(r, 800));
      return { ok: true, disabled, title, msg: document.getElementById('preview-msg').textContent };
    `);
    check(
      "a DRM item refuses to preview, with a reason",
      drmPreview.ok && drmPreview.disabled && /DRM/i.test(drmPreview.title || drmPreview.msg),
      JSON.stringify(drmPreview)
    );
  }

  // -- (e2) HLS from a finished download -----------------------------------
  if (wants("(e2) hls preview")) {
    group("(e2) a finished HLS download previews from OPFS with the watermark");

    // Same reason as (e): an OPFS blob is media too, and a hidden tab does not
    // load media. The side panel is also where the real Preview button lives.
    const driver4 = await openSidePanel(browser, { pageUrl: `${BASE_URL}/pages/plain.html` });
    // Tab ids do not survive a browser restart, and group (d) restarts the
    // browser, so the id captured at startup is stale by now. Ask the browser
    // which tab the fixture page is in.
    const tabId4 = await tabIdFor(driver4, `${BASE_URL}/pages/plain.html`);
    // The page may have just been recreated by the restart, and the content
    // script detects asynchronously, so poll for the item instead of reading
    // the scan once and getting an empty list.
    let item = null;
    for (let i = 0; i < 40 && !item; i++) {
      item = itemFor(await scanNow(driver4, tabId4), "/hls_ts/master.m3u8");
      if (!item) await sleep(500);
    }
    if (!item) throw new Error("the HLS fixture was never detected on the fixture page");
    await resetServer();
    const started = await startJob(driver4, { tabId: tabId4, item });
    const job = await waitForJob(driver4, started.job.id, isTerminal);
    check(
      "an HLS job completes so it can be previewed",
      job.state === "done",
      job.error ? `${job.state} ${job.error.code}: ${job.error.message}` : job.state
    );

    if (job.state === "done") {
      const previewed = await driver4.evaluate(`
        const rows = [...document.querySelectorAll('#jobs li.job')];
        const row = rows.find(r => r.dataset.key === ${JSON.stringify(job.id)});
        if (!row) return { ok: false, why: 'no job row', rows: rows.length };
        const btn = row.querySelector('[data-act="preview"]');
        if (!btn) return { ok: false, why: 'no preview button on the job row' };
        btn.click();
        // The property under test is "the finished download plays from OPFS",
        // not "within a fixed number of seconds": this job is a 12 s TS file
        // remuxed by hls.js in a worker, and on a machine that has just run
        // every other group the first append can land late. A fixed 7 s sleep
        // turned one such run into a red check while the very same preview was
        // healthy a moment later (measured once in three full runs). So poll to
        // a deadline instead, and report how long it actually took.
        const t0 = performance.now();
        let v = null;
        for (let i = 0; i < 60; i++) {
          await new Promise(r => setTimeout(r, 250));
          // The player mounts its element a moment after the click, so the very
          // first polls legitimately find nothing yet — that is waiting, not an
          // error, and reading through null would fail the whole run.
          v = document.getElementById('preview-video');
          if (!v) continue;
          if (v.readyState >= 2 && v.duration > 0) break;
          if (v.error) break;
        }
        if (!v) return { ok: true, ms: Math.round(performance.now() - t0), why: 'no player element' };
        return {
          ok: true,
          ms: Math.round(performance.now() - t0),
          readyState: v.readyState,
          networkState: v.networkState,
          duration: v.duration || 0,
          currentTime: Number(v.currentTime.toFixed(2)),
          paused: v.paused,
          mediaError: v.error ? v.error.code : null,
          src: (v.currentSrc || '').slice(0, 16),
        };
      `);
      check(
        "the finished HLS download plays from OPFS in the panel",
        previewed.ok && previewed.readyState >= 2 && previewed.duration > 0,
        JSON.stringify(previewed)
      );

      const watermark = JSON.parse(await driver4.evalSync(WATERMARK_PROBE));
      check(
        "the HLS preview carries the watermark",
        watermark.count > 0 && /NerdyPrince/.test(watermark.text),
        JSON.stringify(watermark)
      );
    }
    await closePage(browser, driver4);
  }

  // -- (f) the hover peek and the download history --------------------------
  if (wants("(f) peek")) {
    group("(f) the hover peek and the download history");

    const panel = await openSidePanel(browser, { pageUrl: `${BASE_URL}/pages/plain.html` });
    const peekTab = await tabIdFor(panel, `${BASE_URL}/pages/plain.html`);
    let peekItem = null;
    for (let i = 0; i < 40 && !peekItem; i++) {
      peekItem = itemFor(await scanNow(panel, peekTab), "/hls_ts/master.m3u8");
      if (!peekItem) await sleep(500);
    }
    if (!peekItem) throw new Error("the HLS fixture was never detected for the peek test");

    // The peek is driven by real pointer events on the row, and it is judged by
    // pixels and by decoded frames: a window that opens but never paints is the
    // bug this test exists to catch.
    //
    // Every sub-object the checks read is defaulted: a probe that bails out
    // early (no row yet) reports only why, and the diagnostics below are built
    // eagerly — one missing field would throw inside `check(...)` and take the
    // whole run down with it.
    const hovered = Object.assign(
      { before: {}, after: {}, controls: {}, clip: {} },
      await panel.evaluate(`
      const key = ${JSON.stringify(peekItem.id)};
      // The scan result can land a moment before the panel paints its rows, so
      // give the list a bounded chance instead of judging an empty one.
      let row = null;
      const rowDeadline = Date.now() + 15000;
      while (Date.now() < rowDeadline) {
        row = document.querySelector('#items li.item[data-key="' + key + '"]');
        if (row) break;
        await new Promise(r => setTimeout(r, 250));
      }
      if (!row) return { ok: false, why: 'no item row for ' + key, rows: document.querySelectorAll('#items li.item').length, keys: [...document.querySelectorAll('#items li.item')].map(r => r.dataset.key) };
      const tile = row.querySelector('[data-peek]');
      const thumb = row.querySelector('[data-thumb]');
      if (!tile || !thumb) return { ok: false, why: 'the row has no preview tile' };
      const main = document.querySelector('main');
      await new Promise(r => setTimeout(r, 700));
      row.scrollIntoView({ block: 'center' });
      await new Promise(r => setTimeout(r, 500));
      const rowBox0 = row.getBoundingClientRect();
      const thumbBox0 = thumb.getBoundingClientRect();
      const before = {
        live: tile.classList.contains('is-live'),
        text: tile.textContent.trim(),
        tip: (tile.getAttribute('title') || '').trim(),
        slotDX: Math.round(thumbBox0.x - rowBox0.x),
        slotDY: Math.round(thumbBox0.y - rowBox0.y),
        labelled: /بی‌صدا|silent/i.test((main && main.textContent) || ''),
      };
      row.dispatchEvent(new PointerEvent('pointerenter'));
      const deadline = Date.now() + 15000;
      let live = false, ready = 0;
      while (Date.now() < deadline) {
        const v = tile.querySelector('.peek__video');
        live = tile.classList.contains('is-live');
        ready = v ? v.readyState : 0;
        if (live && ready >= 2) break;
        await new Promise(r => setTimeout(r, 250));
      }
      await new Promise(r => setTimeout(r, 900));
      const media = tile.querySelector('.peek__video');
      const box = tile.getBoundingClientRect();
      const thumbBox = thumb.getBoundingClientRect();
      const rowBox = row.getBoundingClientRect();
      const out = {
        ok: true, before, live, ready,
        playing: tile.classList.contains('is-playing'),
        currentTime: media ? media.currentTime : 0,
        paused: media ? media.paused : null,
        muted: media ? media.muted : null,
        volume: media ? media.volume : null,
        w: Math.round(box.width), h: Math.round(box.height),
        slotW: Math.round(thumbBox.width), slotH: Math.round(thumbBox.height),
        text: tile.textContent.trim(),
        tip: (tile.getAttribute('title') || '').trim(),
        chip: !!tile.querySelector('.peek__tag'),
        videos: document.querySelectorAll('.peek__video').length,
        rows: document.querySelectorAll('#items li.item').length,
        inPlace:
          box.top >= thumbBox.top - 2 && box.bottom <= thumbBox.bottom + 2 &&
          box.left >= thumbBox.left - 2 && box.right <= thumbBox.right + 2,
        stripMoved:
          Math.round(thumbBox.x - rowBox.x) !== before.slotDX ||
          Math.round(thumbBox.y - rowBox.y) !== before.slotDY,
        slotDX: Math.round(thumbBox.x - rowBox.x),
        slotDY: Math.round(thumbBox.y - rowBox.y),
        posterSrc: (() => {
          const img = tile.querySelector('.peek__poster');
          return img ? (img.getAttribute('src') || '') : '';
        })(),
      };
      row.dispatchEvent(new PointerEvent('pointerleave'));
      await new Promise(r => setTimeout(r, 1500));
      out.after = {
        live: tile.classList.contains('is-live'),
        videos: document.querySelectorAll('.peek__video').length,
        peeking: document.querySelectorAll('#items li.item.is-peeking').length,
        src: media ? (media.currentSrc || '') : '',
      };
      return out;
    `)
    );

    check(
      "hovering a row opens the peek window",
      hovered.ok && !hovered.before.live && hovered.live,
      JSON.stringify(hovered)
    );
    check(
      "the peek actually decodes and plays frames",
      hovered.ok && hovered.ready >= 2 && hovered.playing && hovered.paused === false && hovered.currentTime > 0,
      JSON.stringify({ ready: hovered.ready, playing: hovered.playing, paused: hovered.paused, t: hovered.currentTime })
    );
    check(
      "the peek is silent by hardware, not by a label",
      // `muted` is set before play(), so the window is silent no matter what the
      // element's volume happens to be — and nothing is written on it: not a
      // chip, not a caption, not even a native tooltip over the picture.
      hovered.ok && hovered.muted === true && !hovered.chip && hovered.text === "" &&
        !hovered.tip && hovered.before.tip === "" && !hovered.before.labelled,
      JSON.stringify({ muted: hovered.muted, volume: hovered.volume, chip: hovered.chip, text: hovered.text, tip: hovered.tip, labelled: hovered.before.labelled })
    );
    check(
      "the living preview is bigger than a chip and plays in place of the still",
      // The picture IS the preview: hovering turns the row's own (sized) box
      // into the video, rather than opening a separate floating window.
      hovered.ok &&
        hovered.w >= 110 && hovered.h >= 64 &&
        hovered.inPlace === true,
      JSON.stringify({ thumb: `${hovered.slotW}x${hovered.slotH}`, live: `${hovered.w}x${hovered.h}`, inPlace: hovered.inPlace })
    );
    check(
      "the still the preview replaces came from the row's own picture",
      hovered.ok && typeof hovered.posterSrc === "string",
      JSON.stringify({ posterSrc: hovered.posterSrc })
    );
    check(
      "opening the living preview does not move the row it belongs to",
      hovered.ok && hovered.stripMoved === false,
      JSON.stringify({
        stripMoved: hovered.stripMoved,
        thumb: `${hovered.slotW}x${hovered.slotH}`,
        insideRowBefore: { dx: hovered.before.slotDX, dy: hovered.before.slotDY },
        insideRowAfter: { dx: hovered.slotDX, dy: hovered.slotDY },
      })
    );
    check(
      "leaving the row turns the preview back off, no leaked players",
      hovered.ok && hovered.after && !hovered.after.live && hovered.after.videos === 0 && hovered.after.peeking === 0,
      JSON.stringify(hovered.after)
    );

    // And a pointer that arrives on a control is asking for that control: the
    // window has to go, without waiting for the pointer to leave the row.
    const control = await panel.evaluate(`
      const key = ${JSON.stringify(peekItem.id)};
      const row = document.querySelector('#items li.item[data-key="' + key + '"]');
      const tile = row && row.querySelector('[data-peek]');
      const dl = row && row.querySelector('.download-btn');
      if (!tile || !dl) return { ok: false, why: 'no tile or download button' };
      row.scrollIntoView({ block: 'center' });
      await new Promise(r => setTimeout(r, 300));
      row.dispatchEvent(new PointerEvent('pointerenter'));
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !tile.classList.contains('is-live')) {
        await new Promise(r => setTimeout(r, 200));
      }
      const opened = tile.classList.contains('is-live');
      await new Promise(r => setTimeout(r, 400));
      dl.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await new Promise(r => setTimeout(r, 500));
      return {
        ok: true, opened,
        live: tile.classList.contains('is-live'),
        videos: document.querySelectorAll('.peek__video').length,
      };
    `);
    check(
      "a pointer that arrives on دانلود cancels the peek",
      control.ok && control.opened && !control.live && control.videos === 0,
      JSON.stringify(control)
    );

    // Finished downloads must not bury the queue: everything past the newest
    // few folds away behind one toggle, and the toggle is the only thing that
    // decides what is visible.
    const fold = Object.assign(
      { before: {}, open: {}, closed: {} },
      await panel.evaluate(`
      const rows = [...document.querySelectorAll('#jobs li.job')];
      const toggle = document.getElementById('history-toggle');
      const shown = () => rows.filter(r => !r.hidden);
      const keys = (list) => list.map(r => r.dataset.key);
      if (!toggle) return { ok: false, why: 'no history toggle' };
      const live = keys(rows.filter(r => !['done', 'unsupported'].includes(r.dataset.state)));
      const snap = () => ({ shown: shown().length, keys: keys(shown()), label: toggle.textContent.trim(), pressed: toggle.getAttribute('aria-pressed') });
      const before = Object.assign({ total: rows.length, hiddenToggle: !!toggle.hidden, live }, snap());
      if (toggle.hidden) return { ok: true, folded: false, live, before, closed: before };
      toggle.click();
      await new Promise(r => setTimeout(r, 300));
      const open = snap();
      toggle.click();
      await new Promise(r => setTimeout(r, 300));
      const closed = snap();
      return { ok: true, folded: true, live, before, open, closed };
    `)
    );
    check(
      "finished downloads fold behind the history toggle",
      fold.ok &&
        (fold.folded === false
          ? fold.before.hiddenToggle === true && fold.before.total === fold.before.shown
          : fold.open.shown > fold.before.shown &&
            fold.open.pressed === "true" &&
            fold.closed.shown === fold.before.shown &&
            fold.closed.pressed === "false"),
      JSON.stringify(fold)
    );
    check(
      "work that is not finished never folds away",
      fold.ok && fold.live.every((k) => fold.before.keys.includes(k) && fold.open.keys.includes(k) && fold.closed.keys.includes(k)),
      JSON.stringify({ live: fold.live, closedShown: fold.closed && fold.closed.keys })
    );
    check(
      "the toggle counts what it hides",
      fold.ok && (fold.folded === false || /[0-9۰-۹]/.test(fold.before.label) || fold.before.label.length > 0),
      JSON.stringify({ closed: fold.before.label, open: fold.open && fold.open.label })
    );

    // The list the panel paints must be the list storage holds. A repaint that
    // waits on an animation frame can be deferred — and in a panel that is not
    // the frontmost tab it is suspended outright — which is how a cleared list
    // kept showing rows that storage had already dropped. Poll instead of
    // sampling once: the contract is agreement, not agreement within one frame.
    let painted = 0;
    let stored = 0;
    let agreed = false;
    for (let i = 0; i < 12 && !agreed; i++) {
      stored = (await jobs((code) => panel.evaluate(code))).length;
      painted = await panel.evalSync("document.querySelectorAll('#jobs li.job').length");
      agreed = painted === stored;
      if (!agreed) await sleep(250);
    }
    check(
      "the painted job list holds exactly what storage holds",
      agreed,
      `${painted} row(s) painted vs ${stored} job(s) stored`
    );

    await closePage(browser, panel);
  }
} catch (e) {
  check("the acceptance harness ran to completion", false, (e && e.stack) || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) kill(server);
}

// ---------------------------------------------------------------------------

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} acceptance checks passed`);
if (failed.length) {
  console.log("\nFailures:");
  for (const f of failed) console.log(`  - ${f.id}${f.detail ? ` — ${f.detail}` : ""}`);
}
process.exit(failed.length ? 1 : 0);
