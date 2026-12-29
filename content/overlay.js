// ---------------------------------------------------------------------------
// Content script: the on-page one-click controls.
//
// The side panel is where Magpie is *managed*; this is where it is *used*: two
// tiny, self-effacing one-click buttons that sit over a video — a Record button
// at the video's bottom-LEFT corner, and a Download button at its bottom-RIGHT
// corner.
//
// HOW THEY STICK TO THE VIDEO (this is the part that makes it feel professional):
// the previous version pinned a `position: fixed` host over the video and
// rewrote its `getBoundingClientRect()` every animation frame. A fixed layer is
// composited apart from the page, so on a fast scroll the JS placed it one frame
// behind and it visibly *lagged* the picture — like a decal that never quite
// arks. Instead we now anchor the host with `position: absolute` *inside the
// page content*, as a child of the video's nearest positioned ancestor. Both the
// video and our host are then part of the same scroll flow, so the browser moves
// them together natively — no per-frame maths, no lag, at any scroll speed. We
// only recompute geometry when the layout can actually change (resize, a DOM
// mutation, fullscreen), never on scroll.
//
// It also only appears when it is wanted: an IntersectionObserver plus a
// "coverage" check hide the whole cluster unless the video is essentially fully
// in view (or, for a video larger than the window, filling it). A chip lingering
// over a half-scrolled-away video looked cheap; now it fades out cleanly.
//
// Everything is rendered inside a Shadow DOM so neither the page's CSS nor the
// extension's can leak into the other.
//
// Crafted with NP Developer by Nerdy Prince
// ---------------------------------------------------------------------------

(() => {
  if (globalThis.__npMagpieOverlay) return;
  globalThis.__npMagpieOverlay = true;

  const HIDE_KEY = "npMagpieOverlayHidden";
  /** How far in from the video's corner each button sits. */
  const INSET = 10;
  /** A video must be at least this big to deserve controls (skips thumbnails). */
  const MIN_W = 220;
  const MIN_H = 124;
  /** Don't let more than this many clusters exist at once. */
  const MAX_VIDEOS = 24;
  /**
   * The video must be *meaningfully* visible to earn the controls: at least
   * 25% of what could be on screen (clamped to the video's own box when the
   * video is smaller than the window). It used to be 85%, which hid the
   * buttons on X's current layout — the video sits beside a sidebar and
   * under a header, so a normal in-view video never covered 85% of the
   * viewport and the buttons almost never appeared. A control over a
   * half-scrolled-away video still fades out cleanly.
   */
  const MIN_COVERAGE = 0.25;
  /** IntersectionObserver steps, so our own coverage check is re-run as a video
   *  scrolls in and out. The callback is a *trigger* only; we compute the truth. */
  const THRESHOLDS = Array.from({ length: 21 }, (_, i) => i / 20);

  /** One entry per live <video>: its element, anchor, shadow host, its buttons. */
  const live = new Map(); // HTMLVideoElement -> record
  const byVideo = new WeakMap();
  let paused = false;

  // The "hidden" preference is per browser, not per page: a user who hid the
  // buttons once means it everywhere.
  let hidden = false;
  /**
   * True once this content script's extension context has gone stale (the
   * extension was reloaded/updated while this page stayed open). Chrome throws
   * "Extension context invalidated" from every chrome.* call in an orphaned
   * script; touching chrome.runtime.lastError inside a callback can throw too.
   * We detect it once, stop the page-side UI work, and tell the user to
   * refresh the page instead of surfacing a raw English exception.
   */
  let orphaned = false;
  const INVALIDATED_RE = /extension context invalidated|context invalidated/i;
  const refreshMsg = "اکستنشن به‌روزرسانی شد؛ صفحه را یک‌بار رفرش کن";

  function markOrphaned() {
    if (orphaned) return;
    orphaned = true;
    try {
      mo.disconnect();
    } catch {
      /* ignore */
    }
    clearInterval(measureTimer);
    for (const entry of live.values()) {
      try {
        entry.io?.disconnect();
        entry.ro?.disconnect();
        entry.frame.style.display = "none";
      } catch {
        /* ignore */
      }
    }
  }

  function isAlive() {
    if (orphaned) return false;
    try {
      return !!(chrome && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  try {
    chrome.storage.local.get(HIDE_KEY, (v) => {
      try {
        hidden = !!(v && v[HIDE_KEY]);
        paintAll();
      } catch {
        /* extension reloaded */
      }
    });
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (orphaned || area !== "local" || !changes[HIDE_KEY]) return;
      hidden = !!changes[HIDE_KEY].newValue;
      try {
        paintAll();
      } catch {
        /* ignore */
      }
    });
  } catch {
    /* extension reloaded */
  }

  function send(message, timeoutMs = 20000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (!isAlive()) {
          markOrphaned();
          resolve({ ok: false, invalidated: true, error: refreshMsg });
          return;
        }
        resolve({ ok: false, error: "timeout" });
      }, timeoutMs);
      if (!isAlive()) {
        settled = true;
        clearTimeout(timer);
        markOrphaned();
        resolve({ ok: false, invalidated: true, error: refreshMsg });
        return;
      }
      try {
        chrome.runtime.sendMessage(message, (reply) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          let err = null;
          try {
            err = chrome.runtime.lastError;
          } catch (e) {
            err = e;
          }
          if (err) {
            const text = (err && err.message) || String(err);
            if (INVALIDATED_RE.test(text)) {
              markOrphaned();
              resolve({ ok: false, invalidated: true, error: refreshMsg });
              return;
            }
            resolve({ ok: false, error: text });
          } else {
            resolve(reply === undefined ? { ok: false, error: "no response" } : reply);
          }
        });
      } catch (e) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const text = (e && e.message) || String(e);
        if (INVALIDATED_RE.test(text) || /receiving end does not exist/i.test(text)) {
          markOrphaned();
          resolve({ ok: false, invalidated: true, error: refreshMsg });
          return;
        }
        resolve({ ok: false, error: text });
      }
    });
  }

  // -------------------------------------------------------------------------
  // Styles — one shadow root per cluster, everything scoped inside it.
  // -------------------------------------------------------------------------

  const CSS = `
    :host { all: initial; }
    /* The host is an invisible frame that exactly covers the video's box. It is
       an absolutely-positioned child of the video's own container, so it scrolls
       with the picture natively (no lag) instead of chasing it each frame. */
    .frame {
      position: absolute;
      inset: 0;
      pointer-events: none;
      font: 500 12px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      opacity: 1;
      transition: opacity .18s ease;
    }
    /* Hidden when the video is not basically filling the view — see MIN_COVERAGE. */
    .frame[data-show="0"] { opacity: 0; pointer-events: none; }
    .corner {
      position: absolute;
      bottom: ${INSET}px;
      display: flex;
      align-items: center;
      gap: 6px;
      transition: opacity .22s ease, transform .22s ease;
    }
    .corner--left { left: ${INSET}px; }
    .corner--right { right: ${INSET}px; }

    /* The master toggle sits at the video's TOP-CENTER — deliberately not
       stacked on the Download button. The player's own control bar owns the
       bottom corners (fullscreen, settings, captions), so a chip there covered
       the player's buttons; the top-centre of the picture is the one strip the
       player never claims. It is the one control that is always present, so it
       is what both tucks the two buttons away and brings them back. */
    .toggle-wrap {
      position: absolute;
      top: ${INSET}px;
      left: 50%;
      transform: translateX(-50%);
      display: flex;
      transition: opacity .22s ease;
    }

    .frame[data-collapsed="1"] .corner { opacity: 0; pointer-events: none; transform: translateY(4px); }
    button {
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 34px;
      min-width: 34px;
      padding: 0 11px;
      border-radius: 999px;
      border: 1px solid rgba(255,255,255,.18);
      background: rgba(18,16,22,.62);
      color: #f4eefb;
      cursor: pointer;
      backdrop-filter: blur(9px) saturate(1.2);
      -webkit-backdrop-filter: blur(9px) saturate(1.2);
      box-shadow: 0 6px 20px -10px rgba(0,0,0,.8);
      transition: background .18s, border-color .18s, opacity .18s, transform .12s;
      app-region: no-drag;
    }
    button:hover { background: rgba(30,26,38,.82); border-color: rgba(255,255,255,.32); }
    button:active { transform: scale(.94); }
    button:focus-visible { outline: 2px solid #c9a2ff; outline-offset: 2px; }
    button svg { width: 15px; height: 15px; display: block; }
    .label { white-space: nowrap; }

    /* The whole cluster tucks into one small, faint chip until the user asks for
       it — so it never competes with the video for attention. The toggle is
       always visible (it is how they ask), sitting at the top-centre. */
    .frame[data-collapsed="1"] button:not(.toggle) { display: none; }
    .frame[data-collapsed="1"] .toggle { opacity: .4; background: rgba(18,16,22,.34); }
    .toggle-wrap:hover .toggle { opacity: .96; background: rgba(28,24,34,.8); }

    /* The toggle is the master control: a touch smaller than the action buttons
       so it stays out of the way, but never so small it is hard to hit. */
    .toggle { min-width: 30px; height: 30px; padding: 0 8px; }
    .toggle svg { width: 14px; height: 14px; }
    .toggle .label { font-size: 11px; }

    .dl { color: #f6ecff; }
    .dl[data-busy="1"] { opacity: .6; }

    .rec { color: #ffd9d9; }
    .rec[data-on="1"] {
      color: #fff;
      border-color: rgba(255,86,86,.75);
      background: rgba(150,20,30,.72);
    }
    .rec .dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: #ff5a5a; box-shadow: 0 0 0 0 rgba(255,90,90,.7);
    }
    .rec[data-on="1"] .dot { animation: pulse 1.3s ease-out infinite; background:#fff; }
    @keyframes pulse {
      0% { box-shadow: 0 0 0 0 rgba(255,90,90,.7); }
      100% { box-shadow: 0 0 0 12px rgba(255,90,90,0); }
    }
    .time { font-variant-numeric: tabular-nums; font-size: 11px; opacity: .92; }

    .toast {
      position: absolute;
      left: 50%;
      bottom: 48px;
      transform: translate(-50%, 6px);
      max-width: 260px;
      padding: 8px 12px;
      border-radius: 12px;
      background: rgba(20,18,24,.92);
      color: #f4eefb;
      font: 500 12px/1.5 system-ui, sans-serif;
      border: 1px solid rgba(255,255,255,.14);
      box-shadow: 0 10px 30px -12px rgba(0,0,0,.9);
      pointer-events: none;
      opacity: 0;
      transition: opacity .2s, transform .2s;
    }
    .toast[data-show="1"] { opacity: 1; transform: translate(-50%, 0); }

    @media (prefers-reduced-motion: reduce) {
      .frame, .corner, button, .toast { transition: none; }
      .rec[data-on="1"] .dot { animation: none; }
    }
  `;

  const DL_ICON =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2v8.2M4.6 7.6 8 11l3.4-3.4M3 13.4h10"/></svg>';
  const REC_ICON =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="3.1" fill="currentColor" stroke="none"/><path d="M8 3.4a4.6 4.6 0 0 0-4.6 4.6"/></svg>';
  // The master toggle shows a doubled chevron: pointing down-and-in when the
  // buttons are showing (they will tuck away), up-and-out when they are hidden
  // (they will come back).
  const TUCK_ICON =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5 8 9.5l4-4"/><path d="M4 10.5 8 14.5l4-4"/></svg>';
  const SHOW_ICON =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10.5 8 6.5l4 4"/><path d="M4 5.5 8 1.5l4 4"/></svg>';

  // -------------------------------------------------------------------------
  // Anchoring — the host lives *in the content*, welded to the video's box.
  // -------------------------------------------------------------------------

  /**
   * The nearest ancestor that can serve as the containing block for an
   * absolutely-positioned child, plus whether we had to fall back to the
   * document root (in which case the containing block is the initial containing
   * block and offsets are simply document coordinates). Walking to a positioned
   * ancestor (or the body) keeps both the video and our host inside the same
   * scroll flow, so the browser scrolls them together with no JS in the loop.
   */
  function findAnchor(video) {
    let el = video.parentElement;
    while (el && el !== document.documentElement) {
      try {
        if (getComputedStyle(el).position !== "static") return { el, root: false };
      } catch {
        /* ignore */
      }
      el = el.parentElement;
    }
    return { el: document.body || document.documentElement, root: true };
  }

  function makeHost(anchor) {
    const host = document.createElement("div");
    host.setAttribute("data-np-magpie", "overlay");
    // `all:initial` shields the host from any page rule; position/size are set
    // from the video's box in `measure()`.
    host.style.cssText =
      "all:initial;position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483300;";
    const root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CSS;
    root.appendChild(style);
    anchor.appendChild(host);
    return { host, root };
  }

  // -------------------------------------------------------------------------
  // One cluster per video
  // -------------------------------------------------------------------------

  function attach(video) {
    if (byVideo.has(video)) return;
    if (live.size >= MAX_VIDEOS) return;

    const found = findAnchor(video);
    const baseAnchor = found.el;
    const baseRoot = found.root;
    const { host, root } = makeHost(baseAnchor);
    const frame = document.createElement("div");
    frame.className = "frame";
    // Shown by default (one-click Download/Record), until the user tucks it away.
    frame.setAttribute("data-collapsed", hidden ? "1" : "0");
    frame.setAttribute("data-show", "0");

    // Left corner: Record (the "Stream" button). Right corner: Download.
    const leftCorner = document.createElement("div");
    leftCorner.className = "corner corner--left";
    const rightCorner = document.createElement("div");
    rightCorner.className = "corner corner--right";

    const toggle = document.createElement("button");
    toggle.className = "toggle";
    toggle.type = "button";
    toggle.title = "محو/نمایش دکمه‌های Magpie";
    toggle.setAttribute("aria-label", toggle.title);
    // `data-collapsed="1"` means the two action buttons are tucked away, so the
    // toggle must offer to bring them back (SHOW). Otherwise it offers to tuck
    // them away (TUCK).
    toggle.innerHTML = hidden ? SHOW_ICON : TUCK_ICON;

    const dl = document.createElement("button");
    dl.className = "dl";
    dl.type = "button";
    dl.title = "دانلود یک‌کلیکی این ویدیو";
    dl.innerHTML = DL_ICON + '<span class="label">دانلود</span>';

    const rec = document.createElement("button");
    rec.className = "rec";
    rec.type = "button";
    rec.title = "ضبط یک‌کلیکی ویدیوی در حال پخش (استریم)";
    rec.innerHTML = REC_ICON + '<span class="label">ضبط</span>';

    // Download sits flush against the bottom-right corner; Record against the
    // bottom-left. The master toggle rides at the top-centre, clear of both the
    // player's own control bar and the two action buttons.
    const toggleWrap = document.createElement("div");
    toggleWrap.className = "toggle-wrap";
    toggleWrap.append(toggle);
    rightCorner.append(dl);
    leftCorner.append(rec);
    frame.append(leftCorner, rightCorner, toggleWrap);
    root.appendChild(frame);

    const toast = document.createElement("div");
    toast.className = "toast";
    root.appendChild(toast);
    let toastTimer = 0;
    const say = (text, ms = 2600) => {
      toast.textContent = text;
      toast.setAttribute("data-show", "1");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toast.setAttribute("data-show", "0"), ms);
    };

    const entry = {
      video,
      baseAnchor,
      baseRoot,
      anchor: baseAnchor,
      host,
      frame,
      toggle,
      dl,
      rec,
      say,
      recState: null,
      timer: 0,
      io: null,
      ro: null,
    };
    byVideo.set(video, entry);
    live.set(video, entry);

    toggle.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      // The chevron flips between two states: expand the two buttons, or tuck
      // them away into a faint chip (remembered across sites).
      const collapsed = frame.getAttribute("data-collapsed") === "1";
      if (collapsed) {
        frame.setAttribute("data-collapsed", "0");
        toggle.innerHTML = TUCK_ICON;
        persistHidden(false);
      } else {
        frame.setAttribute("data-collapsed", "1");
        toggle.innerHTML = SHOW_ICON;
        persistHidden(true);
      }
    });

    dl.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void startDownload(entry);
    });

    rec.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void toggleRecord(entry);
    });

    // Observe visibility: IO is only a *trigger*; `measure()` computes the real
    // coverage (IO's own ratio is relative to the video, which is wrong for a
    // video larger than the window).
    try {
      entry.io = new IntersectionObserver(() => measure(entry), { threshold: THRESHOLDS });
      entry.io.observe(video);
    } catch {
      /* older engine — the safety interval still keeps it correct */
    }
    // Re-measure when the video or its container changes size.
    try {
      if (typeof ResizeObserver === "function") {
        entry.ro = new ResizeObserver(() => measure(entry));
        entry.ro.observe(video);
        if (baseAnchor && baseAnchor.nodeType === 1) entry.ro.observe(baseAnchor);
      }
    } catch {
      /* ignore */
    }

    measure(entry);
  }

  /** Move the host under whichever element is actually being painted. */
  function ensureAnchor(entry) {
    const v = entry.video;
    const want =
      document.fullscreenElement && document.fullscreenElement.contains(v)
        ? document.fullscreenElement
        : (entry.anchor && entry.anchor.isConnected ? entry.anchor : entry.baseAnchor);
    if (!want || !want.isConnected) return;
    // Re-attach when the host was torn out (a re-render that keeps the <video>
    // but drops our node) or when fullscreen re-homed us.
    if (entry.anchor !== want || !entry.host.isConnected) {
      entry.anchor = want;
      want.appendChild(entry.host);
    }
  }

  /**
   * Recompute the host's box and whether the cluster deserves to be on screen.
   * Geometry is expressed *relative to the anchor* (not the viewport), so it
   * stays valid through scrolling and only needs updating when the layout
   * genuinely changes.
   */
  function measure(entry) {
    const v = entry.video;
    if (!v.isConnected) {
      detach(v);
      return;
    }
    ensureAnchor(entry);
    const anchor = entry.anchor;

    const vr = v.getBoundingClientRect();
    let visibleStyle = true;
    try {
      visibleStyle = getComputedStyle(v).visibility !== "hidden";
    } catch {
      /* ignore */
    }
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const visW = Math.max(0, Math.min(vr.right, vw) - Math.max(vr.left, 0));
    const visH = Math.max(0, Math.min(vr.bottom, vh) - Math.max(vr.top, 0));
    const visibleArea = visW * visH;
    const videoArea = Math.max(1, vr.width * vr.height);
    const fitsViewport = vr.width <= vw && vr.height <= vh;
    // A player that fits in the viewport keeps controls while essentially all of
    // it is in view; a half-scrolled-away small player hides them. Oversized
    // players only need to cover a quarter of the viewport.
    const visibleEnough = fitsViewport
      ? visibleArea / videoArea >= 0.85
      : coverageOf(vr) >= MIN_COVERAGE;
    const big = vr.width >= MIN_W && vr.height >= MIN_H && visibleStyle;
    const show = big && !paused && visibleEnough;

    // Write geometry only when it actually moved — avoids needless style recalc.
    if (anchor && anchor.isConnected) {
      let left, top;
      if (entry.baseRoot && anchor === entry.baseAnchor) {
        // Containing block is the initial containing block: offsets are document
        // coordinates (scroll + viewport), independent of the body's margin.
        left = Math.round(vr.left + (window.scrollX || 0));
        top = Math.round(vr.top + (window.scrollY || 0));
      } else {
        const ar = anchor.getBoundingClientRect();
        left = Math.round(vr.left - ar.left + anchor.scrollLeft - anchor.clientLeft);
        top = Math.round(vr.top - ar.top + anchor.scrollTop - anchor.clientTop);
      }
      const w = Math.round(vr.width);
      const h = Math.round(vr.height);
      const s = entry.host.style;
      if (entry._l !== left) s.left = left + "px";
      if (entry._t !== top) s.top = top + "px";
      if (entry._w !== w) s.width = w + "px";
      if (entry._h !== h) s.height = h + "px";
      entry._l = left;
      entry._t = top;
      entry._w = w;
      entry._h = h;
    }

    const want = show ? "1" : "0";
    // Keep the last visibility decision inspectable by diagnostics/tests without
    // changing the rendered DOM contract.
    entry.host.dataset.npShow = want;
    entry.host.dataset.npCov = String(Math.round(coverageOf(vr) * 1000) / 1000);
    if (entry.frame.getAttribute("data-show") !== want) entry.frame.setAttribute("data-show", want);
  }

  /** How much of what could be on screen is actually covered by the video. */
  function coverageOf(vr) {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    if (vw <= 0 || vh <= 0 || vr.width <= 0 || vr.height <= 0) return 0;
    const w = Math.max(0, Math.min(vr.right, vw) - Math.max(vr.left, 0));
    const h = Math.max(0, Math.min(vr.bottom, vh) - Math.max(vr.top, 0));
    const denom = Math.min(vr.width * vr.height, vw * vh);
    return denom > 0 ? (w * h) / denom : 0;
  }

  function measureAll() {
    for (const entry of live.values()) measure(entry);
  }

  function persistHidden(value) {
    hidden = value;
    if (!isAlive()) return;
    try {
      try { const p = chrome.storage.local.set({ [HIDE_KEY]: value }); if (p && p.catch) p.catch(() => {}); } catch { /* ignore */ }
    } catch {
      /* extension reloaded */
    }
  }

  function detach(video) {
    const entry = byVideo.get(video);
    if (!entry) return;
    if (entry.recState) stopRecord(entry, "video removed").catch(() => {});
    try {
      entry.io?.disconnect();
      entry.ro?.disconnect();
    } catch {
      /* ignore */
    }
    entry.host.remove();
    byVideo.delete(video);
    live.delete(video);
  }

  // The side panel follows the visible video, so the buttons do too — but a
  // video the user scrolled past must not keep a chip on screen.
  function paintAll() {
    for (const entry of live.values()) {
      const want = hidden ? "1" : "0";
      if (entry.frame.getAttribute("data-collapsed") !== want) {
        entry.frame.setAttribute("data-collapsed", want);
        entry.toggle.innerHTML = want === "1" ? SHOW_ICON : TUCK_ICON;
      }
    }
    measureAll();
  }

  // -------------------------------------------------------------------------
  // One-click Download
  // -------------------------------------------------------------------------

  /**
   * A stable identifier for THIS element that outlives navigation inside an SPA.
   *
   * A `blob:` src is a page-local handle, so it tells the service worker
   * nothing about which player is which on a feed with several videos. Media
   * ids in the poster URL (Twitter's `amplify_video_thumb/2130335…/img/…`),
   * the element's own title/data attributes, or an id we stamp on the element
   * itself give the background a way to resolve the clicked player's own
   * stream instead of guessing among the tab's rows.
   */
  function blobKeyOf(video) {
    try {
      const poster = video.poster || video.getAttribute("poster") || "";
      const m = /(\d{8,})/.exec(poster);
      if (m) return m[1];
      const labelled =
        (video.getAttribute("data-title") || "") +
        " " +
        (video.getAttribute("title") || "") +
        " " +
        (video.getAttribute("aria-label") || "") +
        " " +
        (video.getAttribute("data-media-id") || "") +
        " " +
        (video.getAttribute("data-video-id") || "") +
        " " +
        (video.getAttribute("data-content-id") || "") +
        " " +
        (video.getAttribute("data-item-id") || "");
      const t = /(\d{8,})/.exec(labelled);
      if (t) return t[1];
      // A non-numeric content id the page put on the element (e.g. `vid_ab12`).
      for (const attr of ["data-media-id", "data-video-id", "data-content-id", "data-item-id"]) {
        const raw = (video.getAttribute(attr) || "").trim();
        if (raw.length >= 5 && /^[A-Za-z0-9_-]+$/.test(raw)) return raw;
      }
      // One stable random id per element: it is how the background remembers
      // which stream this exact element resolved to on an earlier click.
      if (!video.dataset.npMagpieKey) {
        video.dataset.npMagpieKey = `el-${Math.random().toString(36).slice(2, 10)}`;
      }
      return video.dataset.npMagpieKey;
    } catch {
      return "";
    }
  }

  /**
   * Media files the page has fetched very recently (Resource Timing, newest
   * first). A blob: player pulls its real stream (playlist/first segment) in
   * the few seconds around `play`; the share of entries whose transfer had
   * overlapped the element's own play is the strongest page-side hint about
   * which stream belongs to this exact `<video>`.
   *
   * Note: `performance.getEntriesByType("resource")` is readable by content
   * scripts (unlike the PerformanceResourceTiming buffer internals) — no page
   * hook, no MAIN-world injection, so it also works under strict page CSPs.
   */
  function recentMediaUrls(since, max = 8) {
    const out = [];
    try {
      const entries = performance.getEntriesByType("resource") || [];
      const floor = Math.max(entries.length - 400, 0);
      const cutoff = since > 0 ? since - 500 : 0;
      for (let i = entries.length - 1; i >= floor; i -= 1) {
        const e = entries[i];
        const name = e && e.name;
        if (!name || !/^https?:/i.test(name)) continue;
        if (!/\.(m3u8|mpd|mp4|webm|mkv|mov|m4v|ts|m4s)(?:[?#]|$)/i.test(name)) continue;
        if (e.initiatorType === "img" || e.initiatorType === "css") continue;
        if (cutoff && e.startTime < cutoff - performance.timeOrigin) continue;
        if (!out.includes(name)) out.push(name);
        if (out.length >= max) break;
      }
    } catch {
      /* performance API unavailable */
    }
    return out;
  }
  /** Epoch-ms of the last time this element started playing in this page. */
  function lastPlayAtOf(v) {
    try {
      return Number(v.dataset.npMagpiePlayAt) || 0;
    } catch {
      return 0;
    }
  }

  async function startDownload(entry) {
    const v = entry.video;
    const btn = entry.dl;
    // A double-click must not launch two jobs for one click; the button stays
    // busy until the service worker answers.
    if (btn.getAttribute("data-busy") === "1") return;
    btn.setAttribute("data-busy", "1");
    const sources = [];
    try {
      const cur = v.currentSrc || v.src || "";
      if (cur) sources.push(cur);
      for (const el of v.querySelectorAll("source")) {
        const u = el.src || el.getAttribute("src") || "";
        if (u && !sources.includes(u)) sources.push(u);
      }
    } catch {
      /* ignore */
    }
    // The most recent media request this page made (playlist/media file) is
    // the best hint for a blob: player when the scan cannot match by id.
    const recent = recentMediaUrls(lastPlayAtOf(v));
    let reply;
    try {
      // YouTube has its own detection/download path; the page element is a
      // blob MSE facade and must not be resolved as a generic X/HLS stream.
      const ytHost = /(^|\.)youtube\.com$/i.test(location.hostname);
      const ytPath = location.pathname === "/watch" || location.pathname.startsWith("/shorts/") || location.pathname.startsWith("/live/");
      const ytId = ytPath ? (new URLSearchParams(location.search).get("v") || (location.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})/) || [])[1] || "") : "";
      if (ytHost && /^[\w-]{11}$/.test(ytId)) {
        const ytReply = await send({ type: "START_YT_JOB", id: ytId, url: location.href });
        if (ytReply && ytReply.ok) entry.say("دانلود یوتیوب در پنل آغاز شد");
        else if (ytReply && ytReply.error && /شناسه|اطلاعات|HTTP/.test(ytReply.error)) {
          // The SW may not yet have the row if the overlay loaded before
          // page detection finished; request the same public metadata path.
          await send({ type: "YT_DETECTED", id: ytId, pageUrl: location.href, title: document.title || "", player: null });
          const retry = await send({ type: "START_YT_JOB", id: ytId, url: location.href });
          entry.say(retry && retry.ok ? "دانلود یوتیوب در پنل آغاز شد" : ((retry && retry.error) || "دانلود یوتیوب آغاز نشد"));
        } else entry.say((ytReply && ytReply.error) || "دانلود یوتیوب آغاز نشد");
        return;
      }
      reply = await send({
        type: "OVERLAY_DOWNLOAD",
        pageUrl: location.href,
        title: document.title || "",
        itemTitle:
          (v.getAttribute &&
            (v.getAttribute("title") ||
              v.getAttribute("aria-label") ||
              v.getAttribute("data-title") ||
              v.getAttribute("data-media-id") ||
              v.getAttribute("data-video-id") ||
              v.getAttribute("data-content-id") ||
              v.getAttribute("data-item-id"))) ||
          "",
        src: v.currentSrc || v.src || "",
        blobSrc: /^blob:/i.test(v.currentSrc || v.src || "") ? v.currentSrc || v.src || "" : "",
        sources,
        recent,
        poster: v.poster || "",
        blobKey: blobKeyOf(v),
        elId: v.dataset.npMagpieKey || "",
        play: {
          currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0,
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          lastPlayAt: lastPlayAtOf(v),
          paused: !!v.paused,
        },
        duration: Number.isFinite(v.duration) ? v.duration : 0,
      });
    } finally {
      btn.removeAttribute("data-busy");
    }
    if (reply && reply.ok) {
      entry.say(reply.live ? "ضبط زنده در پنل شروع شد" : "دانلود در پنل آغاز شد");
    } else {
      entry.say((reply && reply.error) || "دانلود آغاز نشد");
    }
  }

  // -------------------------------------------------------------------------
  // One-click Record (capture the playing element)
  // -------------------------------------------------------------------------

  function pickMime(hasAudio) {
    // A codec string that names an audio codec when the captured stream has no
    // audio track makes MediaRecorder refuse to start (or error immediately).
    // A YouTube element, for instance, exposes video only. So the mime is chosen
    // from the tracks that actually exist.
    //
    // Prefer MP4 (H.264 + Opus) when the browser can record it: the result is a
    // single `.mp4` file playable everywhere. Note we name the video codec
    // explicitly — plain `"video/mp4"` makes Chromium pick VP9-in-MP4, which
    // most players cannot open. WebM remains the fallback.
    const mp4 = hasAudio
      ? ["video/mp4;codecs=avc1.42E01E,opus", "video/mp4;codecs=avc1.42E01E,mp4a.40.2"]
      : ["video/mp4;codecs=avc1.42E01E"];
    const webm = hasAudio
      ? ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]
      : ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
    const opts = [...mp4, ...webm, "video/mp4"];
    for (const mime of opts) {
      try {
        if (window.MediaRecorder && MediaRecorder.isTypeSupported(mime)) return mime;
      } catch {
        /* not supported */
      }
    }
    return "";
  }

  /** Blob -> base64 without touching the stack (FileReader, not spread). */
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : "");
      };
      reader.onerror = () => reject(reader.error || new Error("read failed"));
      reader.readAsDataURL(blob);
    });
  }

  function captureStreamOf(video) {
    try {
      if (typeof video.captureStream === "function") return video.captureStream();
      if (typeof video.mozCaptureStream === "function") return video.mozCaptureStream();
    } catch {
      /* some players refuse */
    }
    return null;
  }

  function fmt(sec) {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, "0")}`;
  }

  async function toggleRecord(entry) {
    if (entry.recState) {
      await stopRecord(entry, "saved").catch(() => {});
      return;
    }
    await startRecord(entry);
  }

  async function startRecord(entry) {
    const v = entry.video;
    const stream = captureStreamOf(v);
    if (!stream) {
      entry.say("این پخش‌کننده اجازهٔ ضبط نمی‌دهد");
      return;
    }
    if (!stream.getVideoTracks || !stream.getVideoTracks().length) {
      entry.say("تصویری برای ضبط نشد");
      return;
    }
    const hasAudio = !!(stream.getAudioTracks && stream.getAudioTracks().length);
    const mime = pickMime(hasAudio);
    const open = await send({
      type: "CAPTURE_START",
      pageUrl: location.href,
      title: document.title || "",
      mime: mime || "video/webm",
    });
    if (!open || !open.ok || !open.jobId) {
      entry.say((open && open.error) || "شروع ضبط ممکن نشد");
      return;
    }

    let recorder;
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (e) {
      await send({ type: "CAPTURE_ABORT", jobId: open.jobId });
      entry.say("ضبط در این مرورگر پشتیبانی نمی‌شود");
      return;
    }

    const state = {
      jobId: open.jobId,
      recorder,
      chunks: 0,
      nextSeq: 0,
      sentSeqs: new Set(),
      startedAt: Date.now(),
      pending: Promise.resolve(),
      failed: null,
      stopping: null,
    };
    entry.recState = state;
    entry.rec.setAttribute("data-on", "1");
    entry.rec.title = "توقف و ذخیرهٔ ضبط";
    const label = entry.rec.querySelector(".label");
    if (label) label.textContent = "توقف";
    state.timer = setInterval(() => {
      const t = entry.rec.querySelector(".time");
      const text = fmt((Date.now() - state.startedAt) / 1000);
      if (t) t.textContent = text;
      else {
        const span = document.createElement("span");
        span.className = "time";
        span.textContent = text;
        entry.rec.appendChild(span);
      }
    }, 500);

    const failState = (reason, msg) => {
      if (state.failed) return;
      state.failed = msg || reason || "capture write failed";
      entry.say(`ضبط با خطا متوقف شد: ${state.failed}`);
    };

    const sendChunk = async (blob, final = false) => {
      if (!blob || !blob.size) return true;
      let b64 = "";
      try {
        b64 = await blobToBase64(blob);
      } catch (e) {
        failState("encode", `تبدیل قطعهٔ ضبط ناموفق بود (${(e && e.message) || e || "error"})`);
        return false;
      }
      if (!b64) {
        failState("encode", "قطعهٔ خالی از ضبط دریافت شد");
        return false;
      }
      const seq = state.nextSeq;
      const reply = await send(
        { type: "CAPTURE_CHUNK", jobId: state.jobId, data: b64, seq, final },
        30000
      );
      if (!reply || reply.ok !== true) {
        failState("chunk", (reply && reply.error) || "ذخیرهٔ قطعهٔ ضبط ناموفق بود");
        return false;
      }
      state.nextSeq += 1;
      state.chunks = state.nextSeq;
      state.sentSeqs.add(seq);
      return true;
    };

    recorder.ondataavailable = (event) => {
      if (!event.data || !event.data.size) return;
      if (state.failed) return;
      // Serialise uploads so chunks arrive in sequence and a single failed
      // write poisons the session instead of being silently dropped.
      state.pending = state.pending
        .then(() => sendChunk(event.data))
        .catch((e) => {
          failState("queue", (e && e.message) || String(e));
        });
    };
    recorder.onerror = (event) => {
      const why = (event && event.error && event.error.name) || "";
      failState("recorder", why ? `خطای ضبط (${why})` : "خطای ضبط");
      void stopRecord(entry, "error");
    };
    stream.getVideoTracks().forEach((track) => {
      track.addEventListener("ended", () => {
        if (!state.failed && entry.recState === state) {
          entry.say("پایان جریان تصویر؛ ضبط در حال ذخیره است");
          void stopRecord(entry, "track-ended");
        }
      }, { once: true });
    });

    try {
      recorder.start(2000);
    } catch (e) {
      clearInterval(state.timer);
      entry.recState = null;
      entry.rec.removeAttribute("data-on");
      await send({ type: "CAPTURE_ABORT", jobId: open.jobId });
      entry.say("ضبط آغاز نشد");
      return;
    }
    entry.say("ضبط آغاز شد؛ برای ذخیره دوباره بزن");
  }

  function stopRecord(entry, reason) {
    const state = entry.recState;
    if (!state) return Promise.resolve();
    if (state.stopping) return state.stopping;
    entry.recState = null;
    clearInterval(state.timer);
    entry.rec.removeAttribute("data-on");
    entry.rec.title = "ضبط یک‌کلیکی ویدیوی در حال پخش (استریم)";
    const label = entry.rec.querySelector(".label");
    if (label) label.textContent = "ضبط";
    const t = entry.rec.querySelector(".time");
    if (t) t.remove();

    state.stopping = new Promise((resolve) => {
      const finish = async () => {
        // Let the last dataavailable flush through the same ordered chain, then
        // finalize only once the sink has acknowledged every chunk.
        await state.pending.catch(() => {});
        let closed;
        if (state.failed) {
          closed = await send({ type: "CAPTURE_ABORT", jobId: state.jobId }, 60000).catch(() => null);
          entry.say(`ذخیره نشد: ${state.failed}`);
          try {
            state.recorder && state.recorder.stream && state.recorder.stream.getTracks &&
              state.recorder.stream.getTracks().forEach((tr) => { try { tr.stop(); } catch { /* ignore */ } });
          } catch { /* ignore */ }
          resolve();
          return;
        }
        closed = await send({ type: "CAPTURE_CLOSE", jobId: state.jobId }, 60000).catch((e) => ({
          ok: false,
          error: (e && e.message) || String(e),
        }));
        const ok = !!(closed && closed.ok);
        entry.say(
          ok
            ? `ضبط ذخیره شد (${state.chunks} قطعه)`
            : (closed && closed.error) || "ذخیرهٔ ضبط ممکن نشد"
        );
        resolve();
      };
      const rec = state.recorder;
      if (rec && rec.state !== "inactive") {
        let stopped = false;
        const onStop = () => {
          if (stopped) return;
          stopped = true;
          void finish();
        };
        rec.addEventListener("stop", onStop, { once: true });
        rec.addEventListener("error", onStop, { once: true });
        try {
          rec.stop();
        } catch {
          onStop();
        }
      } else {
        void finish();
      }
    });
    return state.stopping;
  }

  // -------------------------------------------------------------------------
  // Discovery — find videos, attach clusters, keep up with the DOM.
  // -------------------------------------------------------------------------

  function scan() {
    const videos = document.querySelectorAll("video");
    let count = 0;
    for (const v of videos) {
      if (count >= MAX_VIDEOS) break;
      if (byVideo.has(v)) {
        count += 1;
        continue;
      }
      // Wait until the element is a real, sized player rather than a stub.
      const r = v.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H) continue;
      attach(v);
      count += 1;
    }
    // Drop any cluster whose video left the DOM.
    for (const v of Array.from(live.keys())) if (!v.isConnected) detach(v);
  }

  let scanTimer = 0;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      scan();
    }, 400);
  }

  const mo = new MutationObserver(() => {
    if (!orphaned) scheduleScan();
  });
  try {
    mo.observe(document.documentElement || document, { childList: true, subtree: true });
  } catch {
    /* detached */
  }

  // NOTE: no `scroll` listener that repositions anything — the whole point of
  // anchoring inside the content is that scrolling needs no JS at all. We only
  // re-measure on things that can change the layout or the visibility gate.
  window.addEventListener("resize", () => measureAll(), { passive: true });
  // Visibility (not geometry) depends on scroll: the host is anchored in document
  // flow, so it moves natively, but the coverage gate must be re-evaluated when
  // the viewport crosses the video edge.
  window.addEventListener("scroll", () => measureAll(), { passive: true });
  document.addEventListener("visibilitychange", () => {
    paused = document.hidden;
    if (!paused) {
      measureAll();
      scheduleScan();
    }
  });
  document.addEventListener("fullscreenchange", () => {
    measureAll();
    scheduleScan();
  });
  window.addEventListener("load", () => measureAll());

  // A video that starts playing is definitely a player worth a control.
  ["play", "playing", "loadedmetadata", "resize"].forEach((evt) =>
    document.addEventListener(
      evt,
      (e) => {
        const t = e.target;
        if (t && t.tagName === "VIDEO") {
          const entry = byVideo.get(t);
          if (entry) measure(entry);
          else scheduleScan();
        }
        measureAll();
      },
      true
    )
  );

  // Track when a video actually starts playing; the Resource Timing window of
  // a blob: player's stream requests lines up with this timestamp.
  document.addEventListener(
    "play",
    (e) => {
      const t = e.target;
      if (t && t.tagName === "VIDEO") {
        try {
          t.dataset.npMagpiePlayAt = String(Date.now());
        } catch {
          /* ignore */
        }
      }
    },
    true
  );

  // A low-frequency safety net: catches exotic layouts (sticky bars, internal
  // scrollers, page animations moving the video) that shift the video without a
  // resize or mutation. It only writes when a value actually changed, so it is a
  // no-op the rest of the time — and it never runs on scroll (scrolling needs no
  // JS at all, because the host is anchored inside the content).
  const measureTimer = setInterval(() => {
    if (orphaned) {
      clearInterval(measureTimer);
      return;
    }
    if (!document.hidden) measureAll();
  }, 250);

  scan();
  scheduleScan();
  let passes = 0;
  const periodic = setInterval(() => {
    if (orphaned) {
      clearInterval(periodic);
      return;
    }
    scan();
    if (++passes >= 10) clearInterval(periodic);
  }, 1500);

  // ---- PROBE_PLAY: short play nudge for one-click target resolution --------
  // When the service worker cannot prove which stream belongs to the clicked
  // blob: element, it asks this frame to play that exact element for ~1.5 s so
  // the player fetches its playlist and the network observer sees it. The
  // element's previous play/pause state is restored.
  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== "PROBE_PLAY") return false;
      if (orphaned || !isAlive()) return false;
      let target = null;
      const want = String(msg.blobKey || "");
      for (const [v, entry] of live) {
        if (!entry || !v.isConnected) continue;
        if (want && blobKeyOf(v) === want) {
          target = v;
          break;
        }
      }
      // No matching element in this frame: stay silent so another frame (an
      // iframe player) can answer the same tab-wide message.
      if (!target) return false;
      const wasPaused = target.paused;
      let started = false;
      try {
        const p = target.play();
        if (p && typeof p.then === "function") {
          p.then(
            () => {
              /* playing */
            },
            () => {}
          );
        }
        started = true;
      } catch {
        /* autoplay refused */
      }
      setTimeout(() => {
        try {
          if (wasPaused && !target.paused) target.pause();
        } catch {
          /* ignore */
        }
      }, 1500);
      try {
        sendResponse({ ok: started, playing: started && !wasPaused });
      } catch {
        /* port closed */
      }
      return true;
    });
  } catch {
    /* extension context invalidated */
  }
})();
