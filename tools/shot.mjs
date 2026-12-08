// ---------------------------------------------------------------------------
// Screenshot the redesigned Magpie panel with mock data (dark + light).
//
// Run: node tools/shot.mjs
//
// Serves the repo over http (module scripts cannot load from file://), renders
// the panel in headless Chromium, injects a chrome.* stub, feeds it a scan and
// a few jobs, and writes docs/panel.png, docs/panel-light.png and
// docs/settings.png.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const out = path.join(repo, "docs");
fs.mkdirSync(out, { recursive: true });

const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".json": "application/json",
};

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "");
    const full = path.join(repo, rel);
    if (!full.startsWith(repo) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end("no");
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}
const PW =
  process.env.PW_CORE || path.join(repo, "..", "nerdy-prince-2fa", "node_modules", "playwright-core");
const scriptPath = path.join(repo, "tools", ".shot.cjs");

const mock = `
  const items = [
    { id: "i1", url: "https://cdn.example/master.m3u8", kind: "hls", title: "Behind the Feather — Episode 3", variants: [{},{},{}], duration: 1840, sources: ["network"] },
    { id: "i2", url: "https://cdn.example/feature.mp4", kind: "direct", title: "Aurora (2026) 4K", sources: ["dom"], duration: 7320 },
    { id: "i3", url: "https://cdn.example/live/index.m3u8", kind: "hls", title: "Live — Signal Deck", live: true, sources: ["network"] },
    { id: "i4", url: "https://cdn.example/audio/track.m4a", kind: "direct", title: "Magpie Theme", audioOnly: true, sources: ["dom"] },
    { id: "i5", url: "https://cdn.example/deleted/master.m3u8", kind: "hls", title: "Old Broadcast (2024)", status: "gone", note: "HTTP 404", sources: ["network"] },
  ];
  const jobs = [
    { id: "j1", state: "downloading", kind: "hls", title: "Behind the Feather — Episode 3", url: "https://cdn.example/master.m3u8", progress: { segmentsDone: 42, segmentsTotal: 180, percent: 23, bytesReceived: 41000000, bytesTotal: 180000000 } },
    { id: "j2", state: "done", kind: "direct", title: "Aurora (2026) 4K", url: "https://cdn.example/feature.mp4", format: "mp4", bytes: 512000000, output: { path: "Magpie/Aurora.mp4" } },
    { id: "j3", state: "failed", kind: "hls", title: "Old Broadcast", url: "https://cdn.example/old.m3u8", error: { code: "HTTP_403", message: "forbidden" } },
  ];
  window.chrome = {
    runtime: {
      getURL: (p) => p,
      lastError: null,
      sendMessage: (msg, cb) => {
        const answer = (r) => { if (cb) cb(r); return Promise.resolve(r); };
        if (msg.type === "GET_SCAN") return answer({ tabId: 1, items, pageUrl: "https://page.example/watch", updatedAt: Date.now() });
        if (msg.type === "GET_JOBS") return answer({ jobs });
        if (msg.type === "GET_SETTINGS") return answer({ subfolder: "Magpie", concurrency: 4, liveMaxSec: 0, maxHistory: 200 });
        if (msg.type === "LIST_VARIANTS") return answer({ ok: true, type: "master", variants: [
          { uri: "1080", bandwidth: 5000000, width: 1920, height: 1080 },
          { uri: "720", bandwidth: 2800000, width: 1280, height: 720 },
        ], best: { uri: "1080" } });
        return answer({ ok: true });
      },
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {} },
    },
    tabs: { query: async () => [{ id: 1, title: "Watch", url: "https://page.example/watch", windowId: 1, active: true }], get: async (id) => ({ id, title: "Watch", url: "https://page.example/watch", windowId: 1, active: true }), onActivated: { addListener: () => {} }, onUpdated: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
    windows: { getCurrent: async () => ({ id: 1 }), onFocusChanged: { addListener: () => {} } },
    downloads: { onChanged: { addListener: () => {} } },
  };
`;

fs.writeFileSync(
  scriptPath,
  `
const { chromium } = require(${JSON.stringify(PW)});
const BASE = process.env.SHOT_BASE;
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox", "--allow-file-access-from-files"] });
  const shoot = async (name, colorScheme) => {
    const page = await browser.newPage({ viewport: { width: 420, height: 940 }, deviceScaleFactor: 2, colorScheme });
    await page.addInitScript(() => { ${mock} });
    await page.goto("file://" + process.env.SHOT_REPO + "/ui/panel.html", { waitUntil: "load" });
    await page.waitForTimeout(1400);
    await page.evaluate(() => document.body.classList.add("is-scanning"));
    await page.screenshot({ path: ${JSON.stringify(out)} + "/" + name + ".png" });
    return page;
  };
  const page = await shoot("panel", "dark");
  // The screening room: open the large preview on the first row.
  await page.evaluate(() => {
    const btn = document.querySelector(".item .preview-btn");
    if (btn) btn.click();
  });
  await page.waitForTimeout(900);
  await page.screenshot({ path: ${JSON.stringify(out)} + "/preview.png" });
  await page.evaluate(() => {
    const close = document.getElementById("preview-close");
    if (close) close.click();
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => document.getElementById("settings-toggle").click());
  await page.waitForTimeout(500);
  await page.screenshot({ path: ${JSON.stringify(out)} + "/settings.png" });
  await page.close();
  await shoot("panel-light", "light");
  await browser.close();
})();
`
);

const server = await serve();
const port = server.address().port;
const chromePath =
  process.env.CHROME_PATH ||
  path.join(process.env.HOME, ".cache/ms-playwright/chromium-1255/chrome-linux64/chrome");

try {
  execFileSync(process.execPath, [scriptPath], {
    stdio: "inherit",
    env: { ...process.env, CHROME_PATH: chromePath, SHOT_REPO: repo },
  });
  console.log("wrote docs/panel.png, docs/panel-light.png, docs/settings.png, docs/preview.png");
} finally {
  server.close();
  fs.rmSync(scriptPath, { force: true });
}
