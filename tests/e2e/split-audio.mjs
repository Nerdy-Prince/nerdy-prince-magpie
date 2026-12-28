#!/usr/bin/env node
// Repro: "one video shows up as two rows (video + audio)" for a split-audio HLS
// master, plus the one-click download picking the wrong (audio) stream.
import {
  BASE_URL, startFixtureServer, resetServer, launch, openSidePanel,
  closePage, kill,
} from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const splitCount = (list) => (list || []).filter((x) => /hls_split/.test(x.url || "")).length;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "fail"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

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

  // The panel binds to the fixture tab; read its id from the panel itself.
  const tabId = await panel.evaluate(`
    const own = (window.__vgPanel && window.__vgPanel.tabId) || -1;
    if (own > -1) return own;
    const tabs = await chrome.tabs.query({});
    const t = tabs.find(t => (t.url || '').startsWith(${JSON.stringify(pageUrl)}));
    return t ? t.id : -1;
  `);

  // Make the fixture page fetch the split master and BOTH children, as hls.js
  // does while playing a demuxed stream.
  await page.evaluate(`
    const urls = [
      '${BASE_URL}/hls_split/master.m3u8',
      '${BASE_URL}/hls_split/video.m3u8',
      '${BASE_URL}/hls_split/audio.m3u8',
    ];
    for (const u of urls) await fetch(u, { cache: 'no-store' }).catch(() => {});
    return urls.length;
  `);

  // Let detection settle.
  let items = [];
  for (let i = 0; i < 40; i++) {
    const res = await panel.evaluate(`return await chrome.runtime.sendMessage({ type: 'GET_SCAN', tabId: ${tabId} });`);
    items = (res && res.items) || [];
    if (splitCount(items) >= 3) break;
    await sleep(500);
  }

  const split = items.filter((x) => /hls_split/.test(x.url || ""));
  console.log("  split items:", JSON.stringify(split.map((x) => ({ url: x.url, kind: x.kind }))));
  check("the split master is detected", split.some((x) => /master\.m3u8$/.test(x.url)));
  check("the split children reach the scan", split.filter((x) => /(video|audio)\.m3u8$/.test(x.url)).length === 2);

  // Wait for rows, then count how many rows speak for the split stream.
  let allRows = [];
  // Rows are revealed only after their preview frame is grabbed; the fixture
  // page holds a dozen sources in one queue, so allow the split master its turn
  // before judging the row list (the audio rendition is hidden the whole time).
  for (let i = 0; i < 150; i++) {
    allRows = JSON.parse(
      await panel.evaluate(`
        return JSON.stringify([...document.querySelectorAll('#items li.item')].map(r => ({
          url: (r.querySelector('.item__title') || {}).title || '',
        })));
      `)
    );
    if (allRows.some((x) => /hls_split\/master\.m3u8/.test(x.url))) break;
    await sleep(1000);
  }
  console.log("  all rows:", JSON.stringify(allRows));
  const splitRows = allRows.filter((x) => /hls_split/.test(x.url));
  console.log("  visible split rows:", JSON.stringify(splitRows));
  check(
    "the split audio/video collapse to ONE visible row (the master)",
    splitRows.length === 1 && /master\.m3u8/.test(splitRows[0].url),
    JSON.stringify(splitRows)
  );
  check(
    "the audio rendition playlist is not listed as a video row",
    !allRows.some((x) => /audio\.m3u8/.test(x.url || "")),
    JSON.stringify(allRows)
  );

  await closePage(browser, page);
  await closePage(browser, panel);
} catch (e) {
  check("the split-audio harness ran to completion", false, (e && e.stack) || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) kill(server);
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall split-audio checks passed");
process.exit(failures ? 1 : 0);
