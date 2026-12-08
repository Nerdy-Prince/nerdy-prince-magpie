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
