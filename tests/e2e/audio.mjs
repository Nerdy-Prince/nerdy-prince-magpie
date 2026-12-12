#!/usr/bin/env node
// The end-to-end proof for the "downloaded videos have no sound" bug.
//
// It drives a REAL download of the CDN-shaped split-audio master (a variant
// whose CODECS lists both codecs while the audio lives in a separate rendition),
// then probes the file the browser actually wrote to disk and asserts it holds
// an audio stream. A structural `parseTracks` check would pass on a silent file
// that merely ADVERTISES an audio track; ffprobe decoding a real audio stream is
// the only honest proof.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  BASE_URL, ROOT, startFixtureServer, resetServer, launch, openSidePanel,
  closePage, kill,
} from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "fail"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

function ffprobeStreams(file) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", file],
    { encoding: "utf8" }
  );
  if (res.status !== 0) return { ok: false, error: (res.stderr || "").trim().slice(0, 200), streams: [] };
  try {
    return { ok: true, streams: JSON.parse(res.stdout || "{}").streams || [] };
  } catch (e) {
    return { ok: false, error: String(e), streams: [] };
  }
}

let browser = null;
let server = null;
try {
  server = await startFixtureServer();
  await resetServer();
  browser = await launch();

  const pageUrl = `${BASE_URL}/pages/plain.html`;
  const page = await browser.newPage(pageUrl);
  await page.goto(pageUrl);
  const panel = await openSidePanel(browser, { pageUrl });

  const tabId = await panel.evaluate(`
    const own = (window.__vgPanel && window.__vgPanel.tabId) || -1;
    if (own > -1) return own;
    const tabs = await chrome.tabs.query({});
    const t = tabs.find(t => (t.url || '').startsWith(${JSON.stringify(pageUrl)}));
    return t ? t.id : -1;
  `);

  // Make the page fetch the CDN-shaped master and its children, so webRequest
  // records them exactly as it would on a real site.
  await page.evaluate(`
    const urls = [
      '${BASE_URL}/hls_split/master-cdn.m3u8',
      '${BASE_URL}/hls_split/video.m3u8',
      '${BASE_URL}/hls_split/audio.m3u8',
    ];
    for (const u of urls) await fetch(u, { cache: 'no-store' }).catch(() => {});
    return urls.length;
  `);

  // Find the detected CDN master item.
  let item = null;
  for (let i = 0; i < 40; i++) {
    const res = await panel.evaluate(`return await chrome.runtime.sendMessage({ type: 'GET_SCAN', tabId: ${tabId} });`);
    item = ((res && res.items) || []).find((x) => /master-cdn\.m3u8$/.test(x.url || ""));
    if (item) break;
    await sleep(500);
  }
  check("the CDN-shaped split master is detected", !!item, item ? item.url : "not found");
  if (!item) throw new Error("the CDN master was never detected; cannot test audio");

  // Start a real download through the service worker / offscreen engine.
  const started = await panel.evaluate(`
    return await chrome.runtime.sendMessage({
      type: 'START_JOB', tabId: ${tabId}, item: ${JSON.stringify(item)}, variant: null, mode: 'download',
    });
  `);
  check("the download job starts", !!(started && started.ok), JSON.stringify(started));
  if (!started || !started.ok) throw new Error("could not start the job");

  // Poll until terminal.
  let job = null;
  for (let i = 0; i < 150; i++) {
    const all = await panel.evaluate(`return (await chrome.runtime.sendMessage({ type: 'GET_JOBS' })).jobs;`);
    job = (all || []).find((j) => j.id === started.job.id) || null;
    if (job && ["done", "failed", "unsupported", "interrupted"].includes(job.state)) break;
    await sleep(1000);
  }
  check(
    "the download completes",
    jout(job),
    job && job.state === "done" ? `${job.output && job.output.path}` : JSON.stringify(job && (job.error || job.state))
  );

  const savedPath = job && job.output && job.output.path;
  check("the browser wrote the file to disk", !!savedPath && fs.existsSync(savedPath), savedPath || "no path");

  if (savedPath && fs.existsSync(savedPath)) {
    const probe = ffprobeStreams(savedPath);
    const kinds = probe.streams.map((s) => s.codec_type);
    check(
      "the saved file decodes and carries an AUDIO stream (it has sound)",
      probe.ok && kinds.includes("audio"),
      probe.ok ? `streams: ${JSON.stringify(probe.streams)}` : probe.error
    );
    check("the saved file also carries the video stream", probe.ok && kinds.includes("video"), JSON.stringify(kinds));
  }

  await closePage(browser, page);
  await closePage(browser, panel);
} catch (e) {
  check("the audio harness ran to completion", false, (e && e.stack) || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) kill(server);
}

// Small helper kept here so the message above stays readable.
function jout(job) {
  return !!(job && job.state === "done");
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall audio checks passed");
process.exit(failures ? 1 : 0);
