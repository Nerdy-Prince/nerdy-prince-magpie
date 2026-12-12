#!/usr/bin/env node
// Drive the on-page Capture (record) path end to end in a real browser:
// open the plain page, run the overlay's CAPTURE_START/CHUNK/CLOSE handshake
// against the extension, and assert the job finishes `done` with bytes on disk.
import {
  BASE_URL, startFixtureServer, resetServer, launch, openSidePanel, closePage, kill, jobs, waitForJob,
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

  // A capture job needs a real element with frames. Use the fixture MP4.
  const opened = await panel.evaluate(`
    const r = await chrome.runtime.sendMessage({ type: 'CAPTURE_START', pageUrl: ${JSON.stringify(pageUrl)}, title: 'capture test', mime: 'video/webm;codecs=vp9' });
    return JSON.stringify(r);
  `);
  const open = JSON.parse(opened);
  check("the capture job opens a sink", open && open.ok === true, opened);

  if (open && open.jobId) {
    // Feed two chunks (any bytes will do for the save path).
    for (let i = 0; i < 2; i++) {
      // 1 KiB of base64 zeros.
      const data = btoaBytes(new Uint8Array(1024));
      const res = await panel.evaluate(`
        return JSON.stringify(await chrome.runtime.sendMessage({ type: 'CAPTURE_CHUNK', jobId: ${JSON.stringify(open.jobId)}, data: ${JSON.stringify(data)} }));
      `);
      check(`chunk ${i} is accepted`, /"ok":true/.test(res), res);
    }

    const closed = await panel.evaluate(`
      return JSON.stringify(await chrome.runtime.sendMessage({ type: 'CAPTURE_CLOSE', jobId: ${JSON.stringify(open.jobId)} }));
    `);
    check("the capture closes and hands over a file", /"ok":true/.test(closed), closed);

    // The save is asynchronous (the browser writes the file, then the job
    // reaches `done`), so poll rather than sampling once.
    let settled = null;
    for (let i = 0; i < 30; i++) {
      const list = await jobs((code) => panel.evaluate(code));
      settled = list.find((j) => j.id === open.jobId);
      if (settled && settled.state === "done") break;
      await sleep(400);
    }
    check(
      "the capture job is recorded as done with bytes",
      !!(settled && settled.state === "done" && settled.bytes > 0),
      JSON.stringify(settled && { state: settled.state, bytes: settled.bytes, format: settled.format })
    );
  }

  await closePage(browser, page);
  await closePage(browser, panel);
} catch (e) {
  check("the capture harness ran to completion", false, (e && e.stack) || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) kill(server);
}

function btoaBytes(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
  return Buffer.from(s, "binary").toString("base64");
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall capture checks passed");
process.exit(failures ? 1 : 0);
