#!/usr/bin/env node
// Browser e2e for local/VPN-like endpoints:
//  1) a local non-media service is never promoted into a scan row;
//  2) a real local media fixture IS detected on an arbitrary port;
//  3) an explicit user endpoint exception lets a non-media local source through.
import {
  BASE_URL, startFixtureServer, resetServer, launch, openSidePanel, closePage, kill,
} from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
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
  const tabId = await panel.evaluate(`
    const own = (window.__vgPanel && window.__vgPanel.tabId) || -1;
    if (own > -1) return own;
    const tabs = await chrome.tabs.query({});
    const t = tabs.find(t => (t.url || '').startsWith(${JSON.stringify(pageUrl)}));
    return t ? t.id : -1;
  `);
  check("panel is bound to the fixture tab", tabId > 0, `tabId=${tabId}`);

  // 1. A local API endpoint with a media-looking path and non-media response
  //    must be rejected by the worker's policy (simulate via DETECTED message).
  const rejected = await panel.evaluate(`
    const r = await chrome.runtime.sendMessage({
      type: 'DETECTED',
      url: 'http://127.0.0.1:1080/api/video.mp4',
      contentType: 'application/json',
      pageUrl: 'http://127.0.0.1:1080/dashboard',
      source: 'network',
      frameId: 0,
      tabId: ${tabId},
    });
    return r;
  `);
  const scan = await panel.evaluate(`return await chrome.runtime.sendMessage({ type: 'GET_SCAN', tabId: ${tabId} });`);
  check(
    "local non-media service is not listed in the scan",
    !(scan.items || []).some((i) => /127\.0\.0\.1:1080\/api\/video\.mp4/.test(i.url || "")),
    `items=${(scan.items || []).length}, reply=${JSON.stringify(rejected)}`
  );

  // 2. A real local media fixture on 127.0.0.1:8333 IS allowed regardless of
  //    the non-default port number.
  const localMedia = await panel.evaluate(`
    const r = await chrome.runtime.sendMessage({
      type: 'DETECTED',
      url: '${BASE_URL}/direct/sample.mp4?portcheck=1',
      contentType: 'video/mp4',
      pageUrl: '${BASE_URL}/pages/plain.html',
      source: 'network',
      frameId: 0,
      tabId: ${tabId},
    });
    return r;
  `);
  await sleep(150);
  const scan2 = await panel.evaluate(`return await chrome.runtime.sendMessage({ type: 'GET_SCAN', tabId: ${tabId} });`);
  check(
    "real local media on a non-default port is listed",
    (scan2.items || []).some((i) => /sample\.mp4\?portcheck=1/.test(i.url || "")),
    `reply=${JSON.stringify(localMedia)}`
  );

  // 3. Explicit exact endpoint exception allows a local non-media source.
  await panel.evaluate(`
    await chrome.runtime.sendMessage({
      type: 'SET_SETTINGS',
      settings: { localExceptions: ['http://127.0.0.1:1080/custom-stream'] },
    });
    return true;
  `);
  await panel.evaluate(`
    return await chrome.runtime.sendMessage({
      type: 'DETECTED',
      url: 'http://127.0.0.1:1080/custom-stream',
      contentType: 'application/json',
      pageUrl: 'http://127.0.0.1:1080/',
      source: 'overlay',
      frameId: 0,
      tabId: ${tabId},
    });
  `);
  await sleep(150);
  const scan3 = await panel.evaluate(`return await chrome.runtime.sendMessage({ type: 'GET_SCAN', tabId: ${tabId} });`);
  check(
    "an explicit local endpoint exception allows that exact endpoint",
    (scan3.items || []).some((i) => /127\.0\.0\.1:1080\/custom-stream$/.test(i.url || "")),
    `items=${(scan3.items || []).length}`
  );

  await closePage(browser, page);
  await closePage(browser, panel);
} catch (e) {
  check("the local-policy harness ran to completion", false, (e && e.stack) || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) kill(server);
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall local-policy checks passed");
process.exit(failures ? 1 : 0);
