// ---------------------------------------------------------------------------
// Content script: page-side detection.
//
// Runs in every frame (all_frames: true). Its only job is to tell the service
// worker what media exists in this frame, and to report DRM signals it can see
// from the page (an "encrypted" event or MediaKeys on a video element).
//
// It deliberately does NOT download anything: the panel and the popup are
// destroyed when closed, and content scripts die with the page. All network
// work happens in the offscreen document.
//
// Detection sources:
//   1. <video>/<source>/<audio> elements, including open shadow roots
//   2. MutationObserver for elements inserted later
//   3. performance.getEntriesByType('resource') for media already loaded
//   4. JSON-LD, og:/twitter: meta tags and <link rel=preload> hints
//   5. DRM: the "encrypted" event, mediaKeys, EME requestMediaKeySystemAccess
//      and the widevine/playready MIME strings a page asks its SourceBuffer for
// ---------------------------------------------------------------------------

(() => {
  // Guard against double-injection (the SW may also inject us on demand).
  if (window.__npMagpieLoaded) return;
  window.__npMagpieLoaded = true;

  // -------------------------------------------------------------------------
  // The extension lists.
  //
  // Content scripts cannot import ES modules (manifest.json declares this file
  // as a classic script), so the arrays below are a copy. They are not the
  // source of truth: core/classify.mjs owns the canonical list, background.js
  // re-exports it, and as soon as this frame can talk to the service worker
  // adoptExtensions() replaces these regexes with ones built from the
  // canonical arrays. The literals only have to be good enough for the passes
  // that run before that reply arrives.
  // -------------------------------------------------------------------------
  const LOCAL_HLS_EXT = ["m3u8"];
  const LOCAL_DASH_EXT = ["mpd"];
  const LOCAL_DIRECT_EXT = [
    "mp4", "m4v", "webm", "mkv", "mov", "ts", "m4s", "ogv", "flv", "3gp",
    "mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac",
  ];

  // Containers that never carry a video track, so the panel can label a hit
  // "audio" instead of offering it as a video.
  const AUDIO_EXTS = new Set(["mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac"]);

  const MAX_RESOURCE_ENTRIES = 500; // a hostile page can have tens of thousands
  const MAX_JSONLD = 50;
  const MAX_WALK = 20000; // elements visited per pass, across shadow roots

  let MEDIA_EXT_RE;
  let PLAYLIST_EXT_RE;
  let AUDIO_EXT_RE;

  /** Build the three regexes from one extension list. */
  function buildRegexes(hls, dash, direct) {
    const escape = (list) => list.map((e) => String(e).replace(/[^a-z0-9]/gi, "")).filter(Boolean);
    const hlsSrc = escape(hls).join("|");
    const dashSrc = escape(dash).join("|");
    const mediaSrc = [...escape(hls), ...escape(dash), ...escape(direct)].join("|");
    const audioSrc = [...AUDIO_EXTS].join("|");
    MEDIA_EXT_RE = new RegExp(`\\.(?:${mediaSrc})(?:[?#]|$)`, "i");
    PLAYLIST_EXT_RE = new RegExp(`\\.(?:${hlsSrc || "m3u8"}|${dashSrc || "mpd"})(?:[?#]|$)`, "i");
    AUDIO_EXT_RE = new RegExp(`\\.(?:${audioSrc})(?:[?#]|$)`, "i");
  }

  buildRegexes(LOCAL_HLS_EXT, LOCAL_DASH_EXT, LOCAL_DIRECT_EXT);

  /**
   * Adopt the canonical lists from the service worker. A missing or failed
   * reply is not an error: the literals above keep working, and the SW still
   * classifies every URL it is told about.
   */
  /** True while this content script's extension context is still valid. */
  function contextAlive() {
    try {
      return !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function adoptExtensions() {
    if (!contextAlive()) return;
    try {
      chrome.runtime.sendMessage({ type: "MEDIA_EXTENSIONS" }, (r) => {
        try {
          void chrome.runtime.lastError;
        } catch {
          /* context invalidated while the reply was in flight */
          return;
        }
        if (!r || !r.ok) return;
        if (!Array.isArray(r.hls) || !Array.isArray(r.dash) || !Array.isArray(r.direct)) return;
        buildRegexes(r.hls, r.dash, r.direct);
      });
    } catch {
      /* the extension was reloaded under us */
    }
  }

  const reported = new Map(); // url -> timestamp, to keep the message rate sane
  const REPORT_DEBOUNCE_MS = 1000;
  /**
   * How many distinct URLs to remember before the oldest are evicted.
   *
   * The debounce only needs recent keys, but the map was never pruned: a
   * long-lived SPA that cycles through media URLs (infinite scroll, a player
   * queue) grew it without bound for the life of the page.
   */
  const MAX_REPORTED = 2000;

  function rememberReport(key, now) {
    reported.set(key, now);
    if (reported.size <= MAX_REPORTED) return;
    const cutoff = [...reported.values()].sort((a, b) => a - b)[Math.floor(reported.size / 2)];
    for (const [k, t] of reported) if (t < cutoff) reported.delete(k);
  }

  let drmReported = new Set();
  const MAX_DRM = 500;

  let orphaned = false;
  let periodic = 0;
  let observer = null;

  /** Stop all periodic work once the extension context is invalidated. */
  function markOrphaned() {
    if (orphaned) return;
    orphaned = true;
    try {
      const root = document.documentElement || document;
      if (root) observer?.disconnect();
    } catch {
      /* ignore */
    }
    clearInterval(periodic);
  }

  function post(obj) {
    if (orphaned || !contextAlive()) {
      markOrphaned();
      return;
    }
    try {
      // With no receiver (the service worker asleep during page load) this
      // returns a rejected promise; left unhandled it surfaces as an uncaught
      // error in the page's own console. An invalidated context rejects with
      // "Extension context invalidated"; treat it as terminal, not as noise.
      const p = chrome.runtime.sendMessage(obj);
      if (p && typeof p.catch === "function") {
        p.catch((e) => {
          if (/extension context invalidated|context invalidated/i.test(String((e && e.message) || e))) {
            markOrphaned();
          }
        });
      }
    } catch (e) {
      if (/extension context invalidated|context invalidated/i.test(String((e && e.message) || e))) {
        markOrphaned();
      }
      // The extension was reloaded or the context is being torn down.
    }
  }

  function absolute(url) {
    try {
      return new URL(url, location.href).href;
    } catch {
      return url;
    }
  }

  /**
   * The name a person would recognise for THIS media.
   *
   * `document.title` is deliberately not used: on a page with nine players every
   * row would carry the same name. The element's own label wins, and the file
   * name of the media URL is the fallback.
   */
  function labelFor(el, url) {
    const own = safely(() =>
      el && el.getAttribute
        ? String(
            el.getAttribute("title") ||
              el.getAttribute("aria-label") ||
              el.getAttribute("data-title") ||
              el.getAttribute("data-media-id") ||
              el.getAttribute("data-video-id") ||
              ""
          ).trim()
        : ""
    );
    if (own) return own;
    try {
      const parts = new URL(url, location.href).pathname.split("/").filter(Boolean);
      const last = parts.length ? parts[parts.length - 1] : "";
      return last ? decodeURIComponent(last) : "";
    } catch {
      return "";
    }
  }

  function report(url, extra = {}) {
    if (!url) return;
    const abs = url.startsWith("blob:") || url.startsWith("data:") ? url : absolute(url);
    const key = abs;
    const now = Date.now();
    if (reported.has(key) && now - reported.get(key) < REPORT_DEBOUNCE_MS) return;
    rememberReport(key, now);

    post({
      type: "DETECTED",
      // blob: URLs are never offered for download; the SW resolves the real
      // source from observed requests. We still report them so it knows a
      // player exists in this frame.
      url: abs,
      isBlob: abs.startsWith("blob:"),
      inFrame: window.top !== window,
      pageUrl: location.href,
      frameUrl: location.href,
      // `document.title` is NOT an item name: it travels separately, and only
      // the cases that really mean the whole page (an unnameable blob player)
      // fall back to it. An item is named by `itemTitle` or by its own URL.
      pageTitle: document.title || "",
      ...extra,
    });
  }

  /** True when a URL names a playlist or a media file this build understands. */
  function looksLikeMedia(url) {
    return !!url && (MEDIA_EXT_RE.test(url) || PLAYLIST_EXT_RE.test(url));
  }

  /** True when the URL names a container that carries no video. */
  function isAudioOnly(url) {
    return !!url && AUDIO_EXT_RE.test(url);
  }

  /** A hint for the panel; the service worker's classify() is authoritative. */
  function kindHint(url) {
    if (!url) return "";
    if (/\.m3u8(?:[?#]|$)/i.test(url)) return "hls";
    if (/\.mpd(?:[?#]|$)/i.test(url)) return "dash";
    return MEDIA_EXT_RE.test(url) ? "direct" : "";
  }

  /**
   * The extra fields every detection carries. Only values we actually have are
   * included, so the SW never has to guess between "absent", "empty" and NaN.
   */
  function meta(url, extra = {}) {
    const out = { ...extra, audioOnly: extra.audioOnly === true || isAudioOnly(url) };
    if (!out.kind) out.kind = kindHint(url) || undefined;
    if (out.kind === undefined) delete out.kind;
    if (extra.mime) out.contentType = extra.mime;
    delete out.mime;
    if (!out.poster) delete out.poster;
    if (!(typeof out.duration === "number" && out.duration > 0)) delete out.duration;
    return out;
  }

  // --- DRM signals ---------------------------------------------------------

  function reportDrm(url, reason) {
    if (!url) return;
    const abs = absolute(url);
    const sig = `${abs}|${reason}`;
    if (drmReported.has(sig)) return;
    if (drmReported.size >= MAX_DRM) drmReported = new Set();
    drmReported.add(sig);
    post({ type: "DRM_SIGNAL", url: abs, reason, pageUrl: location.href, inFrame: window.top !== window });
  }

  /** "com.widevine.alpha" -> "widevine"; the name a person recognises. */
  function keySystemName(keySystem) {
    const s = String(keySystem || "").toLowerCase();
    if (s.includes("widevine")) return "widevine";
    if (s.includes("playready")) return "playready";
    if (s.includes("clearkey")) return "clearkey";
    if (s.includes("fairplay")) return "fairplay";
    return s || "unknown key system";
  }

  /** The codec string a page asks its SourceBuffer for, when it names a CDM. */
  function drmMimeName(mime) {
    const s = String(mime || "").toLowerCase();
    if (s.includes("widevine")) return "widevine";
    if (s.includes("playready")) return "playready";
    return null;
  }

  /**
   * The page-side DRM hooks.
   *
   * These three calls are how a page actually negotiates a CDM, and they are
   * often the only signal available for a stream that never fires "encrypted"
   * on a real element (MSE players attach MediaKeys to the MediaSource rather
   * than to a <video>). Hooking them is only ever additive: the original
   * function still runs and still returns its own value, and a rejection still
   * rejects with the original reason.
   */
  function installDrmHooks() {
    try {
      const eme = navigator.requestMediaKeySystemAccess;
      if (typeof eme === "function" && !eme.__npHooked) {
        const hooked = function (keySystem, configs) {
          try {
            if (/widevine|playready|clearkey|fairplay/i.test(String(keySystem))) {
              reportDrm(location.href, `EME requestMediaKeySystemAccess(${keySystemName(keySystem)})`);
            }
          } catch {
            /* never let detection change the call */
          }
          return eme.apply(this, arguments);
        };
        hooked.__npHooked = true;
        navigator.requestMediaKeySystemAccess = hooked;
      }
    } catch {
      /* requestMediaKeySystemAccess is not writable here */
    }

    try {
      const proto = window.HTMLMediaElement && HTMLMediaElement.prototype;
      const setKeys = proto && proto.setMediaKeys;
      if (typeof setKeys === "function" && !setKeys.__npHooked) {
        const hooked = function (mediaKeys) {
          try {
            if (mediaKeys) {
              reportDrm(this.currentSrc || this.src, "HTMLMediaElement.setMediaKeys was called (EME/DRM)");
            }
          } catch {
            /* ignore */
          }
          return setKeys.apply(this, arguments);
        };
        hooked.__npHooked = true;
        proto.setMediaKeys = hooked;
      }
    } catch {
      /* setMediaKeys is not writable here */
    }

    try {
      const proto = window.MediaSource && MediaSource.prototype;
      const addBuffer = proto && proto.addSourceBuffer;
      if (typeof addBuffer === "function" && !addBuffer.__npHooked) {
        const hooked = function (mime) {
          try {
            const name = drmMimeName(mime);
            if (name) reportDrm(location.href, `MediaSource.addSourceBuffer asked for ${name}`);
          } catch {
            /* ignore */
          }
          return addBuffer.apply(this, arguments);
        };
        hooked.__npHooked = true;
        proto.addSourceBuffer = hooked;
      }
    } catch {
      /* addSourceBuffer is not writable here */
    }
  }

  function watchForDrm(el, src) {
    if (el.__npDrmWatched) return;
    el.__npDrmWatched = true;

    // A short-lived element (a player swapped on every channel change) must not
    // leave a 500 ms interval running after it is gone: the timer stops itself
    // once the element is detached.
    const attached = () => {
      try {
        return el.isConnected !== false;
      } catch {
        return false;
      }
    };

    // The Encrypted Media Extensions event: the definitive DRM signal.
    el.addEventListener("encrypted", () => {
      reportDrm(el.currentSrc || el.src, 'media element fired the "encrypted" event (EME)');
    });

    // A player that marks its own element. Cheap to read, and it is what the
    // page itself believes about the stream.
    try {
      if (el.hasAttribute && el.hasAttribute("data-drm")) {
        reportDrm(src || el.currentSrc || el.src, "the element carries a data-drm attribute");
      }
    } catch {
      /* ignore */
    }

    // mediaKeys being set means the page negotiated a CDM (licence server).
    // Poll briefly rather than continuously.
    let checks = 0;
    const timer = setInterval(() => {
      checks++;
      try {
        if (el.mediaKeys) {
          reportDrm(el.currentSrc || el.src, "HTMLMediaElement.mediaKeys is set (EME/DRM)");
          clearInterval(timer);
          return;
        }
      } catch {
        /* ignore */
      }
      if (checks > 20 || !attached()) clearInterval(timer); // ~10s of watching is plenty
    }, 500);
  }

  // --- Element scanning ----------------------------------------------------

  /**
   * Walk elements, descending into open shadow roots too.
   *
   * The budget stops one pathological page (a 200k-node spreadsheet, say) from
   * turning a scan pass into a visible freeze: a pass runs on every DOM mutation
   * burst, and there are nine of them.
   */
  function* deepElements(root, budget = { left: MAX_WALK }) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    while (node) {
      if (--budget.left < 0) return;
      yield node;
      if (node.shadowRoot) yield* deepElements(node.shadowRoot, budget);
      node = walker.nextNode();
    }
  }

  function srcOf(el) {
    // <source> exposes .src; <video> prefers currentSrc once playing.
    return el.currentSrc || el.src || el.getAttribute("src") || "";
  }

  /** One element can never break a whole pass. */
  function safely(fn) {
    try {
      return fn();
    } catch {
      return undefined;
    }
  }

  /**
   * A media element and its <source> children.
   *
   * <track> children are deliberately skipped: a subtitle file is not a video,
   * and offering one for download is worse than missing it.
   */
  function scanMediaElement(el) {
    const tag = el.tagName;
    const src = srcOf(el);
    const duration = Number.isFinite(el.duration) ? el.duration : 0;
    const poster = safely(() => el.poster || el.getAttribute("poster") || "") || "";
    const label = labelFor(el, src);
    if (src) {
      report(src, meta(src, { element: tag, duration, poster, itemTitle: label, mime: el.getAttribute && el.getAttribute("type") }));
    }
    watchForDrm(el, src);

    for (const s of safely(() => el.querySelectorAll("source")) || []) {
      const ssrc = safely(() => s.src || s.getAttribute("src"));
      if (!ssrc) continue;
      report(
        ssrc,
        meta(ssrc, {
          element: "SOURCE",
          mime: safely(() => s.getAttribute("type")) || "",
          poster,
          duration,
          itemTitle: label || labelFor(s, ssrc),
        })
      );
    }
  }

  function scan() {
    try {
      for (const el of deepElements(document.documentElement || document)) {
        const tag = el.tagName;
        if (el.shadowRoot) observeShadow(el.shadowRoot);
        safely(() => {
          if (tag === "VIDEO" || tag === "AUDIO") {
            scanMediaElement(el);
          } else if (tag === "SOURCE") {
            // Handled from the parent: an orphan <source> names nothing.
          } else if (tag === "A") {
            const href = el.getAttribute("href");
            if (href && looksLikeMedia(href)) report(href, meta(href, { element: "A" }));
          } else if (tag === "IFRAME") {
            // Only the frame's own src, and only when it names media. We never
            // fetch a cross-origin frame: that is the page's business, not ours.
            const src = el.getAttribute("src");
            if (src && looksLikeMedia(src)) report(src, meta(src, { element: "IFRAME" }));
          } else if (tag === "LINK") {
            const rel = (el.getAttribute("rel") || "").toLowerCase();
            if (rel === "preload" || rel === "prefetch" || rel === "video" || rel === "audio") {
              const as = (el.getAttribute("as") || "").toLowerCase();
              const href = el.getAttribute("href");
              if (href && (as === "video" || as === "audio" || looksLikeMedia(href))) {
                report(href, meta(href, { element: "LINK", mime: el.getAttribute("type") || "" }));
              }
            }
          }
        });
      }
    } catch {
      // A hostile page can throw from TreeWalker (detached roots, etc.).
    }
  }

  // --- Structured data and metadata hints ----------------------------------

  /** Walk a JSON-LD value looking for a URL under one of the media keys. */
  function jsonLdUrls(node, out) {
    if (out.length > 20) return;
    if (Array.isArray(node)) {
      for (const v of node) jsonLdUrls(v, out);
      return;
    }
    if (!node || typeof node !== "object") return;
    const type = String(node["@type"] || "");
    const mediaNode = /VideoObject|AudioObject|Clip|Movie|TVEpisode|MusicRecording|MediaObject/i.test(type);
    for (const key of ["contentUrl", "embedUrl", "url"]) {
      const v = node[key];
      if (typeof v === "string" && v && (looksLikeMedia(v) || mediaNode)) {
        out.push({ url: v, via: `JSON-LD ${type || "@graph"}.${key}` });
      }
    }
    for (const v of Object.values(node)) {
      if (v && typeof v === "object") jsonLdUrls(v, out);
    }
  }

  function scanStructuredData() {
    let scripts;
    try {
      scripts = document.querySelectorAll('script[type="application/ld+json"]');
    } catch {
      return;
    }
    const limit = Math.min(scripts.length, MAX_JSONLD);
    for (let i = 0; i < limit; i++) {
      const text = scripts[i].textContent;
      if (!text) continue;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue; // a malformed block is the page's problem, not ours
      }
      const urls = [];
      safely(() => jsonLdUrls(parsed, urls));
      for (const hit of urls) report(hit.url, meta(hit.url, { element: "JSONLD", via: hit.via }));
    }
  }

  // og:video and twitter:player:stream are the two places a page states its
  // media URL outside the DOM. Precomputed, because a scan pass runs often.
  const META_SELECTORS = [
    ["video", 'meta[property="og:video"],meta[property="og:video:url"]'],
    ["video", 'meta[property="og:video:secure_url"]'],
    ["audio", 'meta[property="og:audio"],meta[property="og:audio:url"]'],
    ["audio", 'meta[property="og:audio:secure_url"]'],
    ["video", 'meta[name="twitter:player:stream"]'],
  ];

  function scanMetadata() {
    for (const [kind, selector] of META_SELECTORS) {
      const els = safely(() => document.querySelectorAll(selector)) || [];
      for (const el of els) {
        const url = safely(() => el.getAttribute("content"));
        if (!url) continue;
        const type = safely(() => el.getAttribute("property") || el.getAttribute("name")) || "meta";
        if (kind === "audio") {
          report(url, meta(url, { element: "META", kind: "audio", via: type, audioOnly: true }));
        } else {
          report(url, meta(url, { element: "META", via: type }));
        }
      }
    }
  }

  // --- Resource Timing -----------------------------------------------------

  // Requests a player pipeline is likely to have made. This is only a pre-
  // filter: the extension test in scanResourceTiming() is the gate that keeps a
  // JSON API call from turning into a "video" row, so both conditions must hold.
  const MEDIA_INITIATORS = new Set(["video", "audio", "xmlhttprequest", "fetch", "other"]);

  let timingSeen = new Set();
  function scanResourceTiming() {
    try {
      const entries = performance.getEntriesByType("resource");
      const limit = Math.min(entries.length, MAX_RESOURCE_ENTRIES);
      for (let i = 0; i < limit; i++) {
        const e = entries[i];
        const name = e.name;
        if (!name) continue;
        // This is what finds a playlist or a file the DOM no longer shows — a
        // player that fetched its stream through XHR/fetch before this script
        // was injected leaves nothing but these entries behind.
        if (!MEDIA_INITIATORS.has(e.initiatorType) || !looksLikeMedia(name)) continue;
        if (timingSeen.has(name)) continue;
        timingSeen.add(name);
        report(name, meta(name, { element: "RESOURCE_TIMING", source: "performance", size: e.transferSize || 0 }));
      }
    } catch {
      /* performance API unavailable */
    }
  }

  // --- MutationObserver ----------------------------------------------------

  let scheduled = null;
  function scheduleScan() {
    if (scheduled || orphaned) return;
    scheduled = setTimeout(() => {
      scheduled = null;
      if (!orphaned) pass();
    }, 300);
  }

  function pass() {
    scan();
    scanStructuredData();
    scanMetadata();
    scanResourceTiming();
  }

  /**
   * Observe open shadow roots too.
   *
   * Media injected later inside a shadow root used to be invisible once the
   * eight timed passes ended: the document observer never saw mutations inside a
   * shadow root. Each newly seen open root gets its own observer, so a late
   * shadow-DOM player is caught exactly like a light-DOM one.
   */
  const shadowObserved = new WeakSet();
  function observeShadow(root) {
    if (!root || shadowObserved.has(root)) return;
    try {
      shadowObserved.add(root);
      const obs = new MutationObserver(onMutations);
      obs.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src", "srcset", "data-src"],
      });
    } catch {
      /* a detached or closed root */
    }
  }

  function onMutations(mutations) {
    if (orphaned) return;
    for (const m of mutations) {
      if (m.type === "attributes") return scheduleScan();
      if (m.addedNodes && m.addedNodes.length) return scheduleScan();
    }
  }

  function startObserver() {
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement || document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "srcset", "data-src"],
    });
    return observer;
  }

  // --- Message handling ----------------------------------------------------

  function safeReply(sendResponse, value) {
    try {
      sendResponse(value);
    } catch {
      /* the port closed, or this context is invalidated */
    }
  }

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return false;

      if (msg.type === "SCAN_NOW") {
        // Explicit user action or SW re-detection after an expired URL.
        if (orphaned || !contextAlive()) {
          safeReply(sendResponse, { ok: false, error: "extension context invalidated" });
          return true;
        }
        pass();
        reportYoutube();
        safeReply(sendResponse, { ok: true, frameUrl: location.href });
        return true;
      }

      if (msg.type === "YT_FETCH_PLAYER") {
        // Only the top YouTube document may answer: passive sign-in iframes in
        // the same tab must not consume the message with their accounts.google
        // origin (which answers 403/401).
        if (window.top !== window || !/(^|\.)youtube\.com$/i.test(location.hostname)) return false;
        // YouTube rejects requests whose Origin is a chrome-extension scheme.
        // This fetch runs in the page's own origin, without account cookies,
        // using the same public request the watch page itself makes.
        (async () => {
          try {
            const id = String(msg.id || "");
            if (!/^[\w-]{11}$/.test(id)) throw new Error("bad video id");
            const raw = document.documentElement ? document.documentElement.innerHTML : "";
            let visitor = String(msg.visitor || "") || /"visitorData"\s*:\s*"([^"]+)"/.exec(raw)?.[1] || "";
            if (!visitor) {
              // visitorData is embedded in ytcfg scripts and is required for an
              // anonymous public player response. Fetch the public watch HTML
              // from this page's origin without cookies just to read it.
              try {
                const hr = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}&hl=en`, { credentials: "omit", signal: AbortSignal.timeout(15000) });
                if (hr.ok) visitor = /"visitorData"\s*:\s*"([^"]+)"/.exec(await hr.text())?.[1] || "";
              } catch { /* request below reports the refusal */ }
            }
            const request = (v) => fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
              method: "POST",
              credentials: "omit",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                videoId: id,
                context: { client: { clientName: "VISIONOS", clientVersion: "1.02", deviceMake: "Apple", deviceModel: "RealityDevice17,1", osName: "visionOS", osVersion: "26.5.23O471", hl: "en", ...(v ? { visitorData: v } : {}) } },
                contentCheckOk: true, racyCheckOk: true,
              }),
            }).then(async (res) => ({ status: res.status, json: res.ok ? await res.json() : null }));
            let result = await request(visitor);
            if (!result.json && result.status === 403) {
              // A cached visitor can expire; obtain a fresh one from a public
              // HTML response on the same page origin and retry once.
              let fresh = "";
              try {
                const hr = await fetch("https://www.youtube.com/watch?v=" + encodeURIComponent(id) + "&hl=en", { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(15000) });
                if (hr.ok) fresh = /"visitorData"\s*:\s*"([^"]+)"/.exec(await hr.text())?.[1] || "";
              } catch { /* keep the 403 reply */ }
              if (fresh) result = await request(fresh);
            }
            if (!result.json) {
              safeReply(sendResponse, { ok: false, status: result.status, error: "YouTube player HTTP " + result.status });
              return;
            }
            safeReply(sendResponse, { ok: true, meta: result.json });
          } catch (e) {
            safeReply(sendResponse, { ok: false, error: (e && e.message) || String(e) });
          }
        })();
        return true;
      }

      if (msg.type === "GET_FRAME_INFO") {
        safeReply(sendResponse, { ok: true, pageUrl: location.href, title: document.title, inFrame: window.top !== window });
        return true;
      }

      return false;
    });
  } catch {
    /* extension context invalidated at boot */
  }

  // --- Boot ----------------------------------------------------------------

  // Media events that tell us the real currentSrc even when the page sets it
  // from JavaScript after our first scan.
  ["loadedmetadata", "durationchange", "play", "emptied"].forEach((evt) => {
    document.addEventListener(
      evt,
      (e) => {
        const t = e.target;
        if (t && (t.tagName === "VIDEO" || t.tagName === "AUDIO")) {
          const src = srcOf(t);
          if (src) {
            report(
              src,
              meta(src, {
                element: t.tagName,
                duration: Number.isFinite(t.duration) ? t.duration : 0,
                poster: safely(() => t.poster) || "",
                itemTitle: labelFor(t, src),
                mime: t.getAttribute && t.getAttribute("type"),
              })
            );
          }
          watchForDrm(t, src);
        }
      },
      true
    );
  });

  // One hook installation per frame, before any scan: a page that negotiates a
  // CDM during load must find the hook already in place.
  installDrmHooks();

  // Replace the local extension literals with the canonical ones. Asynchronous
  // and best-effort: the passes below already run against the local copy.
  adoptExtensions();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", pass);
  } else {
    pass();
  }

  startObserver();

  // Dedicated YouTube detection. It reads only the public watch document;
  // it does not hide from the page or bypass bot/sign-in checks. The worker
  // resolves the public player metadata and the offscreen engine downloads.
  let ytSent = "";
  let ytPad = 0;
  function reportYoutube() {
    try {
      const host = location.hostname.toLowerCase();
      if (!/(^|\.)youtube\.com$/.test(host) || location.pathname !== "/watch") return;
      const id = new URLSearchParams(location.search).get("v") || "";
      if (!/^[\w-]{11}$/.test(id)) return;
      const raw = document.documentElement ? document.documentElement.innerHTML : "";
      // The public embedded player block has structured metadata. Re-read
      // documentElement on each pass after late hydration; skip identical
      // frames using length plus sampling instead of assuming first pass had it.
      const p = /ytInitialPlayerResponse\s*=\s*\{/.exec(raw);
      let player = null;
      if (p) {
        const from = raw.indexOf("{", p.index);
        let depth = 0, q = false, esc = false;
        for (let i = from; i < raw.length; i++) {
          const c = raw[i];
          if (q) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') q = false; }
          else if (c === '"') q = true;
          else if (c === "{") depth++;
          else if (c === "}" && --depth === 0) {
            try { player = JSON.parse(raw.slice(from, i + 1)); } catch { player = null; }
            break;
          }
        }
      }
      // YouTube keeps visitorData in ytcfg or the inline config, not always in a
      // bare attribute; the worker also fetches a fresh public watch HTML if
      // the page did not expose one.
      let visitor = /"visitorData"\s*:\s*"([^"]+)"/.exec(raw)?.[1] || "";
      if (!visitor) { try { visitor = window.ytcfg?.get?.("VISITOR_DATA") || ""; } catch { /* isolated world */ } }
      const base = raw.length ^ raw.charCodeAt(Math.min(raw.length - 1, 37)) * 31;
      const sig = id + "|" + (player ? "1" : "0") + "|" + visitor + "|" + base;
      if (!player && !/playabilityStatus/.test(raw)) {
        // The extension's DOM parser may run before hydration; rows still come
        // from generic detection until the dedicated metadata is present.
        if (ytSent !== sig) { ytSent = sig; post({ type: "YT_DETECTED", id, pageUrl: location.href, title: document.title || "", visitor, player: null }); }
        return;
      }
      if (ytSent === sig || orphaned || !contextAlive()) return;
      ytSent = sig;
      post({
        type: "YT_DETECTED",
        id,
        pageUrl: location.href,
        title: document.title || "",
        visitor,
        player,
      });
    } catch {
      /* detection is best-effort */
    }
  }
  reportYoutube();
  let ytPasses = 0;
  let lastHref = location.href;
  const ytTimer = setInterval(() => {
    if (orphaned || !contextAlive()) { clearInterval(ytTimer); return; }
    if (location.href !== lastHref) {
      lastHref = location.href;
      ytSent = "";
      reportYoutube();
      return;
    }
    if (++ytPasses <= 12) reportYoutube();
  }, 1500);

  // A few timed passes catch players that build their DOM late.
  let passes = 0;
  periodic = setInterval(() => {
    if (orphaned || !contextAlive()) {
      markOrphaned();
      return;
    }
    pass();
    if (++passes >= 8) clearInterval(periodic);
  }, 1200);
})();
