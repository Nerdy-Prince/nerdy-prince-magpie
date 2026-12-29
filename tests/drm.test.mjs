// ---------------------------------------------------------------------------
// DRM, manifest and background-hardening tests.
//
// Run: node --test tests/drm.test.mjs
//
// Covers the pieces the engine tests do not reach:
//   * DRM classification for HLS and DASH
//   * the manifest is MV3-valid, needs no web-accessible resources, and keeps
//     its declared minimum Chrome version
//   * `background.js` seeds DNR rule ids past existing rules (the restart bug)
//   * the download handoff survives a service-worker eviction (storage, not a
//     module variable)
// ---------------------------------------------------------------------------

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

// --------------------------------------------------------------------------- DRM

const { hlsDrmReasons, dashDrmReasons } = await import("../core/classify.mjs");
const { parsePlaylist } = await import("../core/hls.mjs");

test("AES-128 with the identity keyformat is not DRM", () => {
  const playlist = parsePlaylist(
    [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      '#EXT-X-KEY:METHOD=AES-128,URI="https://k.test/key"',
      "#EXTINF:4,",
      "seg0.ts",
      "#EXT-X-ENDLIST",
    ].join("\n"),
    "https://c.test/p.m3u8"
  );
  assert.deepEqual(hlsDrmReasons(playlist), []);
});

test("a non-identity keyformat is DRM even on AES-128", () => {
  const playlist = parsePlaylist(
    [
      "#EXTM3U",
      '#EXT-X-KEY:METHOD=AES-128,URI="https://k.test/key",KEYFORMAT="com.widevine"',
      "#EXTINF:4,",
      "seg0.ts",
      "#EXT-X-ENDLIST",
    ].join("\n"),
    "https://c.test/p.m3u8"
  );
  const reasons = hlsDrmReasons(playlist);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /KEYFORMAT/i);
});

test("SAMPLE-AES is DRM", () => {
  const playlist = parsePlaylist(
    ["#EXTM3U", '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"', "#EXTINF:4,", "seg0.ts"].join("\n"),
    "https://c.test/p.m3u8"
  );
  assert.ok(hlsDrmReasons(playlist).some((r) => /SAMPLE-AES/.test(r)));
});

test("a DASH MPD with ContentProtection is DRM", () => {
  const mpd = `<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="urn:uuid:EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED"/></AdaptationSet></Period></MPD>`;
  const reasons = dashDrmReasons(mpd);
  assert.ok(reasons.length >= 1);
  assert.ok(reasons.some((r) => /ContentProtection/i.test(r)));
});

test("a clean DASH MPD reports no DRM", () => {
  const mpd = `<MPD><Period><AdaptationSet><Representation id="v0"/></AdaptationSet></Period></MPD>`;
  assert.deepEqual(dashDrmReasons(mpd), []);
});

// --------------------------------------------------------------------------- manifest

test("the manifest is a valid MV3 declaration", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.name.startsWith("Magpie"), "the extension is renamed");
  assert.equal(manifest.short_name, "Magpie");
  assert.match(manifest.version, /^3\./);
  assert.ok(manifest.background && manifest.background.service_worker === "background.js");
  assert.ok(manifest.side_panel && manifest.side_panel.default_path === "ui/panel.html");
  assert.equal(manifest.minimum_chrome_version, "116");
  // Every file the manifest names must exist.
  for (const rel of [
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((c) => c.js),
  ]) {
    assert.ok(fs.existsSync(path.join(repo, rel)), `missing: ${rel}`);
  }
});

test("no web-accessible resources are exposed to web pages", () => {
  // hls.js, the watermark and the font are all used from extension pages only;
  // exposing them to <all_urls> was an unnecessary attack surface.
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, "manifest.json"), "utf8"));
  const war = manifest.web_accessible_resources || [];
  assert.equal(war.length, 0);
});

test("the redundant activeTab permission is gone", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, "manifest.json"), "utf8"));
  assert.ok(!manifest.permissions.includes("activeTab"));
  // The permissions that are actually needed stay.
  for (const perm of ["webRequest", "downloads", "storage", "offscreen", "sidePanel", "scripting"]) {
    assert.ok(manifest.permissions.includes(perm), `missing permission: ${perm}`);
  }
});

// --------------------------------------------------------------------------- background

// A chrome stub whose session/local storage and DNR registry persist across a
// simulated service-worker restart.
function makePersistentChrome() {
  const local = new Map();
  const session = new Map();
  const dnrRules = new Map();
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
  const chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://np-test/${p}`,
      onMessage: events.message,
      onInstalled: events.installed,
      onStartup: events.startup,
      async sendMessage(msg) {
        if (msg && msg.type === "OFFSCREEN_ACTIVE_JOBS") return { ok: true, jobs: [] };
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
    tabs: { onRemoved: events.tabRemoved, onUpdated: events.tabUpdated, async sendMessage() { return { ok: true }; } },
    downloads: { onChanged: events.downloadChanged, async search() { return []; }, async download() { return 1; } },
    declarativeNetRequest: {
      async updateSessionRules({ addRules, removeRuleIds }) {
        for (const id of removeRuleIds || []) dnrRules.delete(id);
        for (const r of addRules || []) {
          if (dnrRules.has(r.id)) throw new Error(`duplicate rule id ${r.id}`);
          dnrRules.set(r.id, r);
        }
      },
      async getSessionRules() {
        return [...dnrRules.values()];
      },
    },
    contextMenus: { removeAll(cb) { if (cb) cb(); }, create() {}, onClicked: events.menuClicked },
    sidePanel: { async setPanelBehavior() {}, async open() {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    scripting: { async executeScript() { return []; } },
    offscreen: { async createDocument() {} },
  };
  return { chrome, local, session, dnrRules, events };
}

const base = makePersistentChrome();
globalThis.chrome = base.chrome;
await import("../background.js");

async function send(msg, sender = { tab: { id: 7 }, frameId: 0 }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer for ${msg.type}`)), 3000);
    const done = (r) => {
      clearTimeout(timer);
      resolve(r);
    };
    for (const fn of base.events.message.listeners) fn(msg, sender, done);
  });
}

test("a started job is persisted with a fresh, non-colliding id", async () => {
  const res = await send({
    type: "START_JOB",
    tabId: 7,
    item: { id: "it_drm_1", kind: "hls", url: "https://cdn.test/m.m3u8", pageUrl: "https://page.test/" },
  });
  assert.ok(res.ok, "the job starts");
  assert.ok(res.job && res.job.id);
  const jobs = (await base.chrome.storage.local.get("jobs")).jobs;
  assert.ok(jobs[res.job.id], "the job is in storage");
});

test("DNR rule ids are seeded past any already-present rule (restart safe)", async () => {
  // Simulate a previous session that left rule id 50 in place.
  base.dnrRules.set(50, { id: 50, priority: 1, action: { type: "block" }, condition: {} });

  // Drive the real recovery path, which is the one that calls addRefererRule.
  // A job in `failed` with an expired-URL error is re-detected and retried.
  const started = await send({
    type: "START_JOB",
    tabId: 7,
    item: { id: "it_drm_2", kind: "hls", url: "https://cdn.test/x.m3u8", pageUrl: "https://page.test/" },
  });
  await send(
    {
      type: "JOB_PROGRESS",
      jobId: started.job.id,
      state: "failed",
      error: { code: "HTTP_403", message: "expired" },
    },
    {}
  );
  // Give the async recovery a moment to add its rule.
  await new Promise((r) => setTimeout(r, 60));

  // No duplicate-id error means the new id was chosen above 50.
  const ids = [...base.dnrRules.keys()].sort((a, b) => a - b);
  assert.ok(ids.length >= 1);
  assert.equal(new Set(ids).size, ids.length, "no duplicate rule ids");
  assert.ok(ids.some((id) => id > 50), `a new rule was added above the existing one: ${ids}`);
});

test("the download handoff is persisted in session storage, not a module variable", async () => {
  // The service worker is evicted during a download; the mapping from
  // downloadId to job must survive in session storage for onChanged to find it.
  const res = await send(
    { type: "JOB_READY_TO_SAVE", jobId: "j_drm_save", blobUrl: "blob:np/1", filename: "x.mp4", bytes: 10, format: "mp4" },
    {}
  );
  assert.ok(res.ok);
  const stored = (await base.chrome.storage.session.get("blobUrls")).blobUrls || {};
  const entry = Object.values(stored)[0];
  assert.ok(entry, "a handoff record was written to session storage");
  assert.equal(entry.blobUrl, "blob:np/1");
});

// --------------------------------------------------------------------------- scan lifecycle

/**
 * The "videos appear before they can be used" case (measured on Twitter/X).
 *
 * A page whose player feeds MediaSource from a `blob:` URL reports only the
 * blob; the real `.m3u8` arrives later as a plain network request. The blob
 * must become a placeholder in the scan — present, so the real URL can replace
 * it, but addressed nowhere — and the panel must not draw it as a row. When the
 * real request lands, the placeholder is retired and its poster/title/duration
 * are carried onto the real item.
 */
test("a blob: player is recorded as a placeholder and retired by the real URL", async () => {
  const tabId = 41;
  const sender = { tab: { id: tabId }, frameId: 0 };

  // 1. The blob sighting: a placeholder, with the page poster/title it carried.
  const blob = await send(
    {
      type: "DETECTED",
      url: "blob:https://page.test/abc",
      isBlob: true,
      pageUrl: "https://page.test/watch",
      pageTitle: "A page title",
      poster: "https://img.test/poster.jpg",
    },
    sender
  );
  assert.ok(blob.ok, "the blob is accepted");

  let scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items.length, 1);
  const placeholder = scan.items[0];
  assert.equal(placeholder.placeholder, true, "stored as a placeholder");
  assert.equal(placeholder.url, "", "no address to offer");
  assert.equal(placeholder.poster, "https://img.test/poster.jpg", "the poster is kept");

  // 2. The real stream is fetched: the placeholder retires and hands its
  //    poster/title to the row that can actually be used.
  const real = await send(
    { type: "DETECTED", url: "https://cdn.test/v/stream.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/watch" },
    sender
  );
  assert.ok(real.ok);

  scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items.length, 1, "the placeholder was retired, not accumulated");
  const item = scan.items[0];
  assert.equal(item.placeholder, undefined, "the row is a real source");
  assert.equal(item.url, "https://cdn.test/v/stream.m3u8");
  assert.equal(item.kind, "hls");
  assert.equal(item.poster, "https://img.test/poster.jpg", "the poster survived the handover");
  assert.equal(item.title, "A page title", "the page title was carried over");
});

test("a second blob sighting does not stack placeholders", async () => {
  const tabId = 42;
  const sender = { tab: { id: tabId }, frameId: 0 };
  await send({ type: "DETECTED", url: "blob:https://page.test/1", isBlob: true, pageUrl: "https://page.test/" }, sender);
  await send({ type: "DETECTED", url: "blob:https://page.test/2", isBlob: true, pageUrl: "https://page.test/" }, sender);
  const scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items.filter((i) => i.placeholder).length, 1, "one placeholder per page");
});

/**
 * A feed (Twitter's timeline) holds several players at once. Each stream must
 * claim the still image that belongs to it — matched on the media id the page
 * repeats in both URLs — never whichever placeholder happens to be first.
 */
test("each stream claims its own poster on a page with several players", async () => {
  const tabId = 43;
  const sender = { tab: { id: tabId }, frameId: 0 };
  const posterFor = (id) => `https://img.test/thumb/${id}/img/x.jpg`;

  await send({ type: "DETECTED", url: "blob:https://page.test/a", isBlob: true, pageUrl: "https://page.test/", poster: posterFor("1111111111111111111") }, sender);
  await send({ type: "DETECTED", url: "blob:https://page.test/b", isBlob: true, pageUrl: "https://page.test/", poster: posterFor("2222222222222222222") }, sender);

  let scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items.filter((i) => i.placeholder).length, 2, "two players, two placeholders");

  // The second video's stream is fetched first. It must take the second poster.
  await send(
    { type: "DETECTED", url: "https://video.test/amplify_video/2222222222222222222/pl/v.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  const second = scan.items.find((i) => (i.url || "").includes("2222222222222222222"));
  assert.ok(second, "the second stream is a row");
  assert.equal(second.poster, posterFor("2222222222222222222"), "it got its own still, not the first player's");
  assert.equal(scan.items.filter((i) => i.placeholder).length, 1, "only its own placeholder was retired");

  // Now the first stream arrives: the remaining placeholder is the right one.
  await send(
    { type: "DETECTED", url: "https://video.test/amplify_video/1111111111111111111/pl/v.m3u8", contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  const first = scan.items.find((i) => (i.url || "").includes("1111111111111111111"));
  assert.equal(first.poster, posterFor("1111111111111111111"));
  assert.equal(scan.items.filter((i) => i.placeholder).length, 0, "no placeholders left behind");
});

/** The reverse order: the stream was seen first, the element reports later. */
test("a late blob report hands its poster to the row already on screen", async () => {
  const tabId = 44;
  const sender = { tab: { id: tabId }, frameId: 0 };
  const id = "3333333333333333333";

  await send(
    { type: "DETECTED", url: `https://video.test/amplify_video/${id}/pl/v.m3u8`, contentType: "application/vnd.apple.mpegurl", pageUrl: "https://page.test/" },
    sender
  );
  let scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items[0].poster || "", "", "no poster yet");

  await send(
    { type: "DETECTED", url: `blob:https://page.test/${id}`, isBlob: true, pageUrl: "https://page.test/", poster: `https://img.test/thumb/${id}/img/x.jpg` },
    sender
  );
  scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items.length, 1, "no orphan placeholder was created");
  assert.equal(scan.items[0].poster, `https://img.test/thumb/${id}/img/x.jpg`, "the row got the poster");
});

/**
 * A 403/404 must never turn into a row. It can only demote a URL that had
 * already been seen working — that is the struck-through state.
 */
test("a failed response demotes an existing row but never creates one", async () => {
  const tabId = 45;
  const dead = "https://cdn.test/ads/dead.mp4";

  // First: a failure for a URL never seen working.
  base.events.completed.fire(
    {
      tabId,
      requestId: "req-1",
      url: dead,
      statusCode: 404,
      type: "media",
      responseHeaders: [{ name: "content-type", value: "video/mp4" }],
    },
    ["responseHeaders"]
  );
  await new Promise((r) => setTimeout(r, 30));
  let scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan ? scan.items.length : 0, 0, "no row from a failure");

  // A DOM report after the failure creates a row but does not prove recovery.
  await send(
    { type: "DETECTED", url: dead, contentType: "video/mp4", pageUrl: "https://page.test/" },
    { tab: { id: tabId }, frameId: 0 }
  );
  scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items.length, 1);
  assert.equal(scan.items[0].status, "gone", "DOM detection does not override a 404");
  const request = { tabId, requestId: "recover", url: dead, type: "media", frameId: 0, method: "GET" };
  base.events.beforeRequest.fire(request);
  base.events.responseStarted.fire({ ...request, statusCode: 206,
    responseHeaders: [{ name: "content-type", value: "video/mp4" }] });
  await new Promise((r) => setTimeout(r, 30));
  scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items.length, 1);
  assert.equal(scan.items[0].status, "ready", "a successful media response restores the row");

  // ...and only then a 410 can mark it gone.
  base.events.completed.fire(
    { tabId, requestId: "req-2", url: dead, statusCode: 410, type: "media", responseHeaders: [] },
    ["responseHeaders"]
  );
  await new Promise((r) => setTimeout(r, 30));
  scan = (await base.chrome.storage.session.get(`scan:${tabId}`))[`scan:${tabId}`];
  assert.equal(scan.items[0].status, "gone", "an expired row is struck through");
});
