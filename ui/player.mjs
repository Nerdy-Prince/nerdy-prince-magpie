// ---------------------------------------------------------------------------
// NPP — NerdyPrince Player.
//
// A self-contained screening room for the panel's preview overlay: its own
// 16/9 frame, its own transport deck, its own empty, loading and error states.
// It reads the source descriptor it is handed and writes nothing outside its
// own subtree. tokens.css carries the entire visual language.
//
// hls.js is expected as a global (window.Hls), feature-detected, never
// imported. Object URLs are borrowed from the panel: this module only revokes
// URLs it created itself.
//
// Crafted with NP Developer by Nerdy Prince
// ---------------------------------------------------------------------------

import { attachWatermark } from "../lib/watermark.js";

const AUTOHIDE_MS = 2500;
const SEEK_STEP = 5;
const FAST_STEP = 10;
const VOLUME_STEP = 0.05;
const READY_TIMEOUT_MS = 12000;
const FRAME_FALLBACK = 25;
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

const SVG_NS = "http://www.w3.org/2000/svg";
const STROKE = { fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" };
const SOLID = { fill: "currentColor", stroke: "none" };

// Inline geometry only — icons are drawn, never loaded.
const ICONS = {
  play: { box: "0 0 16 16", attrs: SOLID, parts: [{ d: "M4.5 2.2 13 8l-8.5 5.8z" }] },
  pause: { box: "0 0 16 16", attrs: SOLID, parts: [{ d: "M3.5 2h3v12h-3zM9.5 2h3v12h-3z" }] },
  replay: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M13.4 8a5.4 5.4 0 1 1-1.9-4.1" }, { d: "M13.6 1.6v3.1h-3.1" }] },
  back: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M6.5 3.5 2.5 7l4 3.5" }, { d: "M2.5 7h8.2a2.8 2.8 0 0 1 0 5.6H7.5" }] },
  fwd: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M9.5 3.5 13.5 7l-4 3.5" }, { d: "M13.5 7H5.3a2.8 2.8 0 0 0 0 5.6H8.5" }] },
  prevFrame: { box: "0 0 16 16", attrs: SOLID, parts: [{ d: "M12.5 3v10L6 8z" }, { rect: [3.2, 3, 1.6, 10] }] },
  nextFrame: { box: "0 0 16 16", attrs: SOLID, parts: [{ d: "M3.5 3v10L10 8z" }, { rect: [11.2, 3, 1.6, 10] }] },
  volume: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M3.4 6h2.3l3.4-2.8v9.6L5.7 10H3.4z" }, { d: "M11.6 6.3a2.6 2.6 0 0 1 0 3.4" }, { d: "M13.4 4.6a5 5 0 0 1 0 6.8" }] },
  mute: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M3.4 6h2.3l3.4-2.8v9.6L5.7 10H3.4z" }, { d: "m11.2 6.4 3 3.2" }, { d: "m14.2 6.4-3 3.2" }] },
  pip: { box: "0 0 16 16", attrs: STROKE, parts: [{ rect: [2, 3.5, 12, 9], rx: 1.5 }, { rect: [8.4, 8.2, 4.4, 3.3], fill: "currentColor", stroke: "none" }] },
  full: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M6 2.5H2.5V6" }, { d: "M10 2.5h3.5V6" }, { d: "M10 13.5h3.5V10" }, { d: "M6 13.5H2.5V10" }] },
  exitFull: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M2.5 6H6V2.5" }, { d: "M13.5 6H10V2.5" }, { d: "M13.5 10H10v3.5" }, { d: "M2.5 10H6v3.5" }] },
  rate: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M3 4.5h10" }, { d: "M3 8h10" }, { d: "M3 11.5h6" }] },
  edge: { box: "0 0 16 16", attrs: STROKE, parts: [{ d: "M2.5 3.5v9" }, { d: "M6 8h7.5" }, { d: "m10.5 4.8 3.2 3.2-3.2 3.2" }] },
  keys: { box: "0 0 16 16", attrs: STROKE, parts: [{ rect: [1.5, 3.5, 13, 9], rx: 1.5 }, { d: "M4.5 6.5h.01" }, { d: "M7.5 6.5h.01" }, { d: "M10.5 6.5h.01" }, { d: "M5 10h6" }] },
  strip: { box: "0 0 24 24", attrs: STROKE, parts: [{ rect: [5.5, 2.5, 13, 19], rx: 1.5 }, { rect: [3, 5.5, 1.2, 2], fill: "currentColor", stroke: "none" }, { rect: [3, 11, 1.2, 2], fill: "currentColor", stroke: "none" }, { rect: [3, 16.5, 1.2, 2], fill: "currentColor", stroke: "none" }, { rect: [19.8, 5.5, 1.2, 2], fill: "currentColor", stroke: "none" }, { rect: [19.8, 11, 1.2, 2], fill: "currentColor", stroke: "none" }, { rect: [19.8, 16.5, 1.2, 2], fill: "currentColor", stroke: "none" }] },
  crown: { box: "0 0 16 16", attrs: SOLID, parts: [{ d: "M2.6 4.4 5.4 7 8 3.2 10.6 7l2.8-2.6-1.1 7.2H3.7z" }, { rect: [3.7, 12.2, 8.6, 1.3] }] },
};

const MESSAGES = {
  NONE: "برای این مورد چیزی برای پخش پیدا نشد.",
  EMPTY_SOURCE: "نشانی این جریان خالی است، پس چیزی برای پخش نیست.",
  BAD_SOURCE: "این نوع منبع را پخش‌کننده نمی‌شناسد.",
  HLS_MISSING: "موتور پخش HLS در این نسخه در دسترس نیست.",
  NETWORK: "شبکه پاسخ نداد؛ یک‌بار دیگر تلاش کنید.",
  MEDIA: "فایل خراب است یا کدک آن پشتیبانی نمی‌شود.",
  NOT_SUPPORTED: "مرورگر این قالب را پخش نمی‌کند.",
  TIMEOUT: "آماده‌سازی تصویر طول کشید و متوقف شد.",
  HLS_FATAL: "پخش این جریان HLS قطع شد.",
  FULLSCREEN_FAILED: "تمام‌صفحه در این حالت در دسترس نیست.",
  PIP_FAILED: "تصویر در تصویر برای این جریان در دسترس نیست.",
  UNKNOWN: "پخش با خطای ناشناخته متوقف شد.",
};

const RETRYABLE = new Set(["NETWORK", "MEDIA", "TIMEOUT", "HLS_FATAL", "UNKNOWN"]);
const SOURCE_TYPES = new Set(["hls", "blob", "progressive"]);

const SHORTCUTS = [
  ["Space", "پخش / توقف"],
  ["K", "پخش / توقف"],
  ["J", "۱۰ ثانیه عقب"],
  ["L", "۱۰ ثانیه جلو"],
  ["←", "۵ ثانیه عقب"],
  ["→", "۵ ثانیه جلو"],
  [",", "یک فریم عقب"],
  [".", "یک فریم جلو"],
  ["↑", "صدای بیشتر"],
  ["↓", "صدای کمتر"],
  ["M", "بی‌صدا"],
  ["F", "تمام‌صفحه"],
  ["P", "تصویر در تصویر"],
  ["0–9", "پرش به همان دهک"],
  ["H", "همین راهنما"],
];

// aria-keyshortcuts takes UI Events key values, so the help sheet's display
// labels cannot be reused verbatim: for an unshifted letter the key value is
// lowercase, and "K" would advertise Shift+K to assistive tech. Deriving the
// attribute from SHORTCUTS keeps the two from drifting apart; the "0–9" row has
// no single key value and is left to the help sheet.
const KEY_VALUE = {
  Space: "Space",
  K: "k",
  J: "j",
  L: "l",
  "←": "ArrowLeft",
  "→": "ArrowRight",
  "↑": "ArrowUp",
  "↓": "ArrowDown",
  ",": ",",
  ".": ".",
  M: "m",
  F: "f",
  P: "p",
  H: "h",
};

const KEYSHORTCUTS = SHORTCUTS.map(([label]) => KEY_VALUE[label])
  .filter(Boolean)
  .join(" ");

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

/** mm:ss, or h:mm:ss past the hour. */
function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.floor(seconds);
  const pad = (n) => String(n).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const secs = total % 60;
  return hours ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

/** Build an element from a tag and a property bag; `style` is applied with
 *  setProperty so nothing is ever assigned as an inline cssText string. */
function el(tag, props, kids) {
  const node = document.createElement(tag);
  if (props) {
    for (const key of Object.keys(props)) {
      const value = props[key];
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "style") for (const name of Object.keys(value)) node.style.setProperty(name, value[name]);
      else if (key === "dataset") for (const name of Object.keys(value)) node.dataset[name] = value[name];
      else if (key in node) node[key] = value;
      else node.setAttribute(key, String(value));
    }
  }
  if (kids) for (const kid of kids) if (kid) node.appendChild(kid);
  return node;
}

function icon(name, extraClass) {
  const spec = ICONS[name];
  const solid = spec.attrs.stroke === "none";
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", spec.box);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  // Paint comes from the modifier class; the markup only carries geometry.
  svg.setAttribute("class", `npp-ico ${solid ? "npp-ico--solid" : "npp-ico--line"}${extraClass ? ` ${extraClass}` : ""}`);
  for (const attr of Object.keys(spec.attrs)) svg.setAttribute(attr, spec.attrs[attr]);
  for (const part of spec.parts) {
    const child = document.createElementNS(SVG_NS, part.rect ? "rect" : "path");
    if (part.rect) {
      child.setAttribute("x", part.rect[0]);
      child.setAttribute("y", part.rect[1]);
      child.setAttribute("width", part.rect[2]);
      child.setAttribute("height", part.rect[3]);
    } else {
      child.setAttribute("d", part.d);
    }
    for (const attr of Object.keys(part)) {
      if (attr === "rect" || attr === "d") continue;
      child.setAttribute(attr, part[attr]);
    }
    svg.appendChild(child);
  }
  return svg;
}

/**
 * Mount a screening room into `host` and return its API synchronously.
 *
 * @param {HTMLElement} host the panel's preview stage
 * @param {object} [options] title, live, watermark, autoPlay, onError, onStateChange
 */
export function createPlayer(host, options = {}) {
  if (!host || typeof host.appendChild !== "function") {
    throw new TypeError("createPlayer: a host element is required");
  }

  const cfg = {
    title: typeof options.title === "string" ? options.title : "",
    live: !!options.live,
    watermark: !!options.watermark,
    autoPlay: options.autoPlay !== false,
    onError: typeof options.onError === "function" ? options.onError : null,
    onStateChange: typeof options.onStateChange === "function" ? options.onStateChange : null,
  };

  const media = {
    playing: false,
    paused: true,
    buffering: false,
    ended: false,
    duration: 0,
    currentTime: 0,
    muted: false,
    volume: 1,
    rate: 1,
    live: cfg.live,
  };

  let video = null;
  let mark = null;
  let hls = null;
  let lastSource = null;
  let lastError = null;
  let pendingReject = null;
  let loadSeq = 0;
  let frameRate = 0;
  let loopRaf = 0;
  let hideTimer = 0;
  let hideRaf = 0;
  let lastEmit = 0;
  let scrubbing = false;
  let bubbleW = 0;
  let keysOpen = false;
  let menuOpen = false;
  let destroyed = false;

  const dispose = [];

  function later(fn, ms) {
    const id = setTimeout(() => {
      const at = dispose.indexOf(id);
      if (at >= 0) dispose.splice(at, 1);
      if (!destroyed) fn();
    }, ms);
    dispose.push(id);
    return id;
  }

  function clearLater(id) {
    if (!id) return;
    clearTimeout(id);
    const at = dispose.indexOf(id);
    if (at >= 0) dispose.splice(at, 1);
  }

  /** Add a listener that destroy() is guaranteed to remove. */
  function on(node, type, handler, opts) {
    if (!node || typeof node.addEventListener !== "function") return;
    node.addEventListener(type, handler, opts);
    dispose.push({ node, type, handler, opts });
  }

  // -------------------------------------------------------------------------
  // Markup
  // -------------------------------------------------------------------------

  const root = el("div", { class: "npp-root", role: "region", "aria-label": "پخش‌کنندهٔ پیش‌نمایش" });
  const stageEl = el("div", { class: "npp-stage" });
  const filmTop = el("div", { class: "npp-film npp-film--top", "aria-hidden": "true" });
  const filmBottom = el("div", { class: "npp-film npp-film--bottom", "aria-hidden": "true" });

  const art = icon("strip", "npp-art");
  const posterLine = el("p", { class: "npp-poster-line" });
  const codeChip = el("span", { class: "npp-code", hidden: true });
  const retryBtn = el("button", { class: "npp-btn npp-btn--retry", type: "button", hidden: true, text: "تلاش دوباره" });
  const replayBtn = el("button", { class: "npp-btn npp-btn--primary npp-replay", type: "button", hidden: true }, [
    icon("replay", "npp-replay-icon"),
    el("span", { text: "پخش دوباره" }),
  ]);
  const posterBox = el("div", { class: "npp-poster-box" }, [art, posterLine, codeChip, retryBtn, replayBtn]);
  const posterEl = el("div", { class: "npp-poster" }, [posterBox]);

  const ring = el("div", { class: "npp-ring", "aria-hidden": "true" });
  const bufferEl = el("div", { class: "npp-buffer" }, [ring, el("p", { class: "npp-buffer-label", text: "آماده‌سازی تصویر" })]);

  const titleEl = el("span", { class: "npp-title" });
  const liveTimeEl = el("span", { class: "npp-live-time", dir: "ltr" });
  const liveBadge = el("span", { class: "npp-live", hidden: true }, [
    el("span", { class: "npp-live-dot", "aria-hidden": "true" }),
    el("span", { text: "زنده" }),
    liveTimeEl,
  ]);
  const topbar = el("div", { class: "npp-topbar" }, [titleEl, el("span", { class: "npp-spacer" }), liveBadge]);

  const bufferedEl = el("div", { class: "npp-buffered" });
  const playedEl = el("div", { class: "npp-played" });
  const skeletonEl = el("div", { class: "npp-skeleton", "aria-hidden": "true" });
  const marksEl = el("div", { class: "npp-marks", "aria-hidden": "true" });
  const playheadEl = el("div", { class: "npp-playhead", "aria-hidden": "true" });
  const railEl = el("div", { class: "npp-rail" }, [skeletonEl, bufferedEl, playedEl, marksEl, playheadEl]);
  const bubbleEl = el("span", { class: "npp-bubble" }, [el("span", { text: "--:--" })]);
  const scrubEl = el(
    "div",
    {
      class: "npp-scrub",
      role: "slider",
      tabindex: "0",
      "aria-label": "نوار زمان",
      "aria-valuemin": "0",
      "aria-valuemax": "0",
      "aria-valuenow": "0",
      "aria-valuetext": "0:00",
      "aria-disabled": "true",
    },
    [railEl, bubbleEl],
  );

  const btnPlay = el("button", { class: "npp-btn npp-btn--primary", type: "button" }, [icon("play")]);
  const btnBack5 = el("button", { class: "npp-btn", type: "button" }, [icon("back")]);
  const btnFwd5 = el("button", { class: "npp-btn", type: "button" }, [icon("fwd")]);
  const btnPrevFrame = el("button", { class: "npp-btn npp-btn--frame", type: "button" }, [icon("prevFrame")]);
  const btnNextFrame = el("button", { class: "npp-btn npp-btn--frame", type: "button" }, [icon("nextFrame")]);
  const btnEdge = el("button", { class: "npp-btn npp-btn--chip", type: "button", hidden: true }, [icon("edge")]);
  const nowEl = el("span", { class: "npp-time--now", text: "0:00" });
  const durationEl = el("span", { class: "npp-time--dur", text: "--:--" });
  const timeEl = el("span", { class: "npp-time", dir: "ltr" }, [
    nowEl,
    el("span", { class: "npp-time-sep", text: "/" }),
    durationEl,
  ]);

  const btnMute = el("button", { class: "npp-btn", type: "button" }, [icon("volume")]);
  const volEl = el("input", {
    class: "npp-vol",
    type: "range",
    min: "0",
    max: "1",
    step: "0.01",
    value: "1",
    "aria-label": "بلندی صدا",
  });

  const rateLabel = el("span", { class: "npp-rate-label", dir: "ltr", text: "1×" });
  const btnRate = el("button", { class: "npp-btn npp-btn--chip", type: "button", "aria-haspopup": "true", "aria-expanded": "false" }, [
    rateLabel,
    icon("rate"),
  ]);
  const rateButtons = RATES.map((rate) =>
    el("button", {
      class: "npp-btn npp-menu-item",
      type: "button",
      role: "menuitemradio",
      "aria-checked": rate === 1 ? "true" : "false",
      text: `${rate}×`,
      dataset: { rate: String(rate) },
    }),
  );
  const menuEl = el("div", { class: "npp-menu", role: "menu", hidden: true }, rateButtons);
  const rateWrap = el("div", { class: "npp-menu-wrap" }, [menuEl, btnRate]);

  const btnPip = el("button", { class: "npp-btn", type: "button" }, [icon("pip")]);
  const btnFull = el("button", { class: "npp-btn", type: "button" }, [icon("full")]);
  const btnKeys = el("button", { class: "npp-btn", type: "button", "aria-expanded": "false" }, [icon("keys")]);

  const rowMain = el("div", { class: "npp-row", dir: "ltr" }, [
    btnPlay,
    btnBack5,
    btnFwd5,
    btnPrevFrame,
    btnNextFrame,
    btnEdge,
    el("span", { class: "npp-spacer" }),
    timeEl,
  ]);
  const rowTools = el("div", { class: "npp-row", dir: "ltr" }, [
    btnMute,
    volEl,
    el("span", { class: "npp-spacer" }),
    rateWrap,
    btnPip,
    btnFull,
    btnKeys,
  ]);
  const toolbar = el("div", { role: "toolbar", "aria-label": "کنترل‌های پخش" }, [rowMain, rowTools]);
  const transport = el("div", { class: "npp-transport" }, [scrubEl, toolbar]);

  const keysList = el(
    "dl",
    { class: "npp-keys-list" },
    SHORTCUTS.flatMap(([key, label]) => [
      el("dt", {}, [el("kbd", { class: "npp-key", text: key })]),
      el("dd", { text: label }),
    ]),
  );
  const keysEl = el("div", { class: "npp-keys", role: "region", "aria-label": "میان‌برهای صفحه‌کلید", hidden: true }, [
    el("p", { class: "npp-keys-title", text: "میان‌برها" }),
    keysList,
  ]);

  const signEl = el("span", { class: "npp-sign", "aria-hidden": "true" }, [
    icon("crown"),
    el("span", { text: "NerdyPrince" }),
  ]);
  const chromeEl = el("div", { class: "npp-chrome" }, [topbar, el("span", { class: "npp-spacer" }), transport, keysEl]);

  stageEl.appendChild(posterEl);
  stageEl.appendChild(bufferEl);
  stageEl.appendChild(chromeEl);
  stageEl.appendChild(filmTop);
  stageEl.appendChild(filmBottom);
  root.appendChild(stageEl);
  root.appendChild(signEl);
  host.appendChild(root);

  // -------------------------------------------------------------------------
  // Labels and state
  // -------------------------------------------------------------------------

  function label(node, text) {
    node.setAttribute("aria-label", text);
    node.title = text;
  }

  label(scrubEl, "نوار زمان — کلیدهای جهت‌نما برای جابه‌جایی");
  label(btnPlay, "پخش (Space)");
  label(btnBack5, "۵ ثانیه عقب (←)");
  label(btnFwd5, "۵ ثانیه جلو (→)");
  label(btnPrevFrame, "یک فریم عقب (,)");
  label(btnNextFrame, "یک فریم جلو (.)");
  label(btnEdge, "پرش به لبهٔ زنده");
  label(btnMute, "بی‌صدا (M)");
  label(btnRate, "سرعت پخش");
  label(btnPip, "تصویر در تصویر (P)");
  label(btnFull, "تمام‌صفحه (F)");
  label(btnKeys, "میان‌برها (H)");

  // Picture-in-Picture is a browser capability, not a promise: without it the
  // button never appears, because a dead control is worse than a missing one.
  const pipAvailable = "pictureInPictureEnabled" in document && document.pictureInPictureEnabled === true;
  // The preview lives in the side panel, where the Fullscreen API is refused. A
  // button that can only ever raise an error is worse than no button, so it is
  // shown only where fullscreen is genuinely enabled.
  const fullAvailable = document.fullscreenEnabled !== false;

  function setTitle(title) {
    cfg.title = typeof title === "string" ? title : "";
    titleEl.textContent = cfg.title;
    titleEl.title = cfg.title;
    refreshMediaSession();
  }

  function state() {
    return {
      playing: media.playing,
      paused: media.paused,
      buffering: media.buffering,
      ended: media.ended,
      duration: media.duration,
      currentTime: media.currentTime,
      muted: media.muted,
      volume: media.volume,
      rate: media.rate,
      live: media.live,
    };
  }

  function refreshMediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
      if (typeof window.MediaMetadata === "function" && cfg.title) {
        navigator.mediaSession.metadata = new window.MediaMetadata({ title: cfg.title });
      }
      navigator.mediaSession.playbackState = media.playing ? "playing" : "paused";
    } catch (err) {
      // Media Session is a nicety; it may never break playback.
    }
  }

  function emit(force) {
    const now = performance.now();
    if (!force && now - lastEmit < 200) return;
    lastEmit = now;
    refreshMediaSession();
    if (cfg.onStateChange) {
      try {
        cfg.onStateChange(state());
      } catch (err) {
        // A consumer's callback must never take the player down.
      }
    }
  }

  function report(code) {
    if (!cfg.onError) return;
    try {
      cfg.onError({ code, message: MESSAGES[code] || MESSAGES.UNKNOWN, fatal: true });
    } catch (err) {
      // A consumer's callback must never take the player down.
    }
  }

  function fail(code) {
    const retryable = RETRYABLE.has(code) && !!lastSource;
    lastError = { code, message: MESSAGES[code] || MESSAGES.UNKNOWN, fatal: true, retryable };
    media.buffering = false;
    stopPlayback();
    stopLoop();
    root.classList.remove("is-buffering");
    root.classList.add("is-error");
    root.classList.remove("is-chrome-hidden");
    setNotice(lastError.message, code, { retry: retryable ? retry : null });
    emit(true);
    report(code);
  }

  function setNotice(message, code, opts) {
    const options = opts || {};
    posterLine.textContent = message || "";
    codeChip.hidden = !code;
    if (code) codeChip.textContent = code;
    retryBtn.hidden = !options.retry;
    retryHandler = options.retry || null;
    replayBtn.hidden = !options.replay;
    replayHandler = options.replay || null;
  }

  let retryHandler = null;
  let replayHandler = null;

  function clearNotice() {
    root.classList.remove("is-error");
    setNotice("", null, {});
  }

  // -------------------------------------------------------------------------
  // Video element
  // -------------------------------------------------------------------------

  function createVideo() {
    if (video) return video;
    video = el("video", { class: "npp-video", playsInline: true, preload: "metadata", controls: false });
    video.setAttribute("playsinline", "");
    video.disablePictureInPicture = !pipAvailable;
    on(video, "play", onPlay);
    on(video, "playing", onPlaying);
    on(video, "pause", onPause);
    on(video, "waiting", onWaiting);
    on(video, "stalled", onWaiting);
    on(video, "canplay", onCanPlay);
    on(video, "loadedmetadata", onMeta);
    on(video, "durationchange", onMeta);
    on(video, "timeupdate", onTimeUpdate);
    on(video, "progress", ensureLoop);
    on(video, "volumechange", onVolumeChange);
    on(video, "ratechange", onRateChange);
    on(video, "seeking", onSeeking);
    on(video, "seeked", onSeeked);
    on(video, "ended", onEnded);
    on(video, "error", onMediaError);
    on(video, "enterpictureinpicture", onPipChange);
    on(video, "leavepictureinpicture", onPipChange);
    return video;
  }

  function mountVideo() {
    const node = createVideo();
    // Behind the poster: the notice state is never covered by a live frame.
    if (!node.parentNode) stageEl.insertBefore(node, posterEl);
    return node;
  }

  function unmountVideo() {
    if (video && video.parentNode) video.parentNode.removeChild(video);
  }

  /** Release whatever the element was pointed at, without touching URLs we
   *  do not own. */
  function detachVideoSource() {
    if (!video) return;
    video.removeAttribute("src");
    try {
      video.load();
    } catch (err) {
      // A detached element may refuse to reset; the reference is dropped next.
    }
  }

  function readFrameRate() {
    if (!video || frameRate || !video.videoWidth) return;
    try {
      const stream = typeof video.captureStream === "function" ? video.captureStream() : null;
      const track = stream && stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
      const settings = track && track.getSettings ? track.getSettings() : null;
      if (settings && Number.isFinite(settings.frameRate) && settings.frameRate > 0) frameRate = settings.frameRate;
    } catch (err) {
      // captureStream is not universal; the documented default stands in.
    }
  }

  // -------------------------------------------------------------------------
  // Media events
  // -------------------------------------------------------------------------

  function onPlay() {
    media.playing = true;
    media.paused = false;
    media.ended = false;
    root.classList.remove("is-ended");
    ensureLoop();
    scheduleHide();
    renderPlayButton();
  }

  function onPlaying() {
    media.playing = true;
    media.paused = false;
    media.buffering = false;
    root.classList.remove("is-buffering", "is-ended");
    ensureLoop();
    scheduleHide();
    emit(true);
  }

  function onPause() {
    media.playing = false;
    media.paused = true;
    root.classList.remove("is-chrome-hidden");
    cancelHide();
    renderPlayButton();
    emit(true);
  }

  function onWaiting() {
    if (!video || video.ended) return;
    media.buffering = true;
    root.classList.add("is-buffering");
    ensureLoop();
    emit(true);
  }

  function onCanPlay() {
    if (media.buffering) {
      media.buffering = false;
      root.classList.remove("is-buffering");
    }
    emit(true);
  }

  function onMeta() {
    media.duration = Number.isFinite(video.duration) ? video.duration : 0;
    // An endless duration is the signature of a live stream: the deck drops
    // its scrubber even when the panel did not say so up front.
    if (video.duration === Infinity) media.live = true;
    renderScrub();
    emit(true);
  }

  function onTimeUpdate() {
    media.currentTime = video.currentTime;
    renderScrub();
    ensureLoop();
    emit(false);
  }

  function onVolumeChange() {
    media.volume = video.volume;
    media.muted = video.muted;
    volEl.value = String(video.volume);
    renderAudio();
    emit(true);
  }

  function onRateChange() {
    media.rate = video.playbackRate;
    renderRate();
    emit(true);
  }

  function onSeeking() {
    media.buffering = true;
    root.classList.add("is-buffering");
    ensureLoop();
    emit(true);
  }

  function onSeeked() {
    media.currentTime = video.currentTime;
    ensureLoop();
    emit(true);
  }

  function onEnded() {
    media.playing = false;
    media.paused = true;
    media.ended = true;
    root.classList.add("is-ended");
    root.classList.remove("is-chrome-hidden");
    cancelHide();
    stopLoop();
    renderPlayButton();
    if (!lastError) {
      setNotice(cfg.title ? `پایان پخش — ${cfg.title}` : "پایان پخش", null, { replay: replayFromStart });
      root.classList.remove("is-ready");
    }
    emit(true);
  }

  function replayFromStart() {
    if (!video) return;
    media.ended = false;
    root.classList.remove("is-ended");
    try {
      video.currentTime = 0;
    } catch (err) {
      // Some streams refuse a seek to exactly zero; play() still works.
    }
    clearNotice();
    root.classList.add("is-ready");
    play();
  }

  function onMediaError() {
    if (!video || !video.error) return;
    // A detached or as-yet-unpointed element reports nothing worth showing.
    if (!video.getAttribute("src") && !hls) return;
    loadSeq += 1;
    switch (video.error.code) {
      case 1:
        fail("EMPTY_SOURCE");
        break;
      case 2:
        fail("NETWORK");
        break;
      case 3:
        fail("MEDIA");
        break;
      case 4:
        fail("NOT_SUPPORTED");
        break;
      default:
        fail("UNKNOWN");
    }
  }

  function onPipChange() {
    const active = !!document.pictureInPictureElement;
    root.classList.toggle("is-pip", active);
    btnPip.classList.toggle("npp-btn--on", active);
    btnPip.setAttribute("aria-pressed", active ? "true" : "false");
    label(btnPip, active ? "خروج از تصویر در تصویر (P)" : "تصویر در تصویر (P)");
  }

  function onVisibility() {
    if (document.hidden) stopLoop();
    else ensureLoop();
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function renderPlayButton() {
    const playing = media.playing && !media.paused;
    const next = media.ended ? "replay" : playing ? "pause" : "play";
    const text = media.ended ? "پخش دوباره (Space)" : playing ? "توقف (Space)" : "پخش (Space)";
    if (btnPlay.dataset.icon !== next) {
      btnPlay.dataset.icon = next;
      btnPlay.replaceChild(icon(next), btnPlay.firstChild);
    }
    label(btnPlay, text);
    btnPlay.setAttribute("aria-pressed", playing ? "true" : "false");
  }

  function renderAudio() {
    const silent = media.muted || media.volume === 0;
    const next = silent ? "mute" : "volume";
    if (btnMute.dataset.icon !== next) {
      btnMute.dataset.icon = next;
      btnMute.replaceChild(icon(next), btnMute.firstChild);
    }
    label(btnMute, silent ? "باصدا کردن (M)" : "بی‌صدا (M)");
    btnMute.classList.toggle("npp-btn--on", silent);
    btnMute.setAttribute("aria-pressed", silent ? "true" : "false");
  }

  function renderRate() {
    rateLabel.textContent = `${media.rate}×`;
    for (const button of rateButtons) {
      const active = Number(button.dataset.rate) === media.rate;
      button.classList.toggle("is-on", active);
      button.setAttribute("aria-checked", active ? "true" : "false");
    }
  }

  function renderFrameRate() {
    const fps = Math.round(frameRate || FRAME_FALLBACK);
    label(btnPrevFrame, `یک فریم عقب (,) — ${fps} فریم بر ثانیه`);
    label(btnNextFrame, `یک فریم جلو (.) — ${fps} فریم بر ثانیه`);
  }

  /** Total extent of the timeline: the live duration when it is a real number,
   *  otherwise the seekable end (live HLS reports Infinity). */
  function timeline() {
    if (video && Number.isFinite(video.duration) && video.duration > 0) return video.duration;
    if (video && video.seekable && video.seekable.length) return video.seekable.end(video.seekable.length - 1);
    return Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
  }

  function isRtl() {
    return getComputedStyle(root).direction === "rtl";
  }

  function rangeOf(time, total) {
    if (!total) return 0;
    return clamp(time / total, 0, 1);
  }

  function setSpan(node, startRatio, endRatio) {
    if (endRatio <= startRatio) {
      node.style.setProperty("visibility", "hidden");
      return;
    }
    node.style.setProperty("visibility", "visible");
    node.style.setProperty("inset-inline-start", `${startRatio * 100}%`);
    node.style.setProperty("inline-size", `${(endRatio - startRatio) * 100}%`);
  }

  /** Live chrome is a property of the source, not of the media element, so it
   *  is applied even while no <video> exists (notice and loading states). */
  function renderLive() {
    const live = media.live;
    const canEdge = !!video && !!video.seekable && video.seekable.length > 0;
    liveBadge.hidden = !live;
    root.classList.toggle("is-live", live);
    btnEdge.hidden = !live || !canEdge;
    btnEdge.disabled = !live || !canEdge;
  }

  function renderScrub() {
    renderLive();
    if (!video) return;
    const total = timeline();
    const current = video.currentTime || 0;
    const ratio = rangeOf(current, total);

    playedEl.style.setProperty("inline-size", `${ratio * 100}%`);
    playheadEl.style.setProperty("inset-inline-start", `${ratio * 100}%`);

    let bufferedStart = 0;
    let bufferedEnd = 0;
    const ranges = video.buffered;
    if (ranges && ranges.length) {
      bufferedEnd = rangeOf(ranges.end(ranges.length - 1), total);
      for (let i = 0; i < ranges.length; i++) {
        if (current >= ranges.start(i) && current <= ranges.end(i)) {
          bufferedStart = rangeOf(ranges.start(i), total);
          break;
        }
      }
    }
    setSpan(bufferedEl, bufferedStart, bufferedEnd);

    nowEl.textContent = formatTime(current);
    if (media.live) liveTimeEl.textContent = formatTime(current);
    durationEl.textContent = formatTime(total);

    const seekable = Number.isFinite(total) && total > 0;
    scrubEl.setAttribute("aria-disabled", seekable ? "false" : "true");
    scrubEl.setAttribute("aria-valuemax", seekable ? String(Math.round(total)) : "0");
    scrubEl.setAttribute("aria-valuenow", seekable ? String(Math.round(current)) : "0");
    scrubEl.setAttribute("aria-valuetext", `${formatTime(current)} / ${formatTime(total)}`);
  }

  function liveEdgeGap() {
    if (!video || !video.seekable || !video.seekable.length) return 0;
    return video.seekable.end(video.seekable.length - 1) - (video.currentTime || 0);
  }

  // -------------------------------------------------------------------------
  // Chrome autohide
  // -------------------------------------------------------------------------

  function cancelHide() {
    clearLater(hideTimer);
    hideTimer = 0;
    if (hideRaf) {
      cancelAnimationFrame(hideRaf);
      hideRaf = 0;
    }
  }

  function scheduleHide() {
    cancelHide();
    if (media.paused || media.ended || keysOpen || menuOpen || scrubbing) return;
    hideRaf = requestAnimationFrame(() => {
      hideRaf = 0;
      hideTimer = later(() => {
        hideTimer = 0;
        if (!media.paused && !scrubbing && !keysOpen && !menuOpen) root.classList.add("is-chrome-hidden");
      }, AUTOHIDE_MS);
    });
  }

  function reveal() {
    root.classList.remove("is-chrome-hidden");
    scheduleHide();
  }

  // -------------------------------------------------------------------------
  // Frame loop — alive only while something is moving
  // -------------------------------------------------------------------------

  function ensureLoop() {
    if (loopRaf || destroyed) return;
    loopRaf = requestAnimationFrame(tick);
  }

  function stopLoop() {
    if (loopRaf) cancelAnimationFrame(loopRaf);
    loopRaf = 0;
  }

  function tick() {
    loopRaf = 0;
    if (destroyed || !video) return;
    media.currentTime = video.currentTime || 0;
    media.playing = !video.paused && !video.ended && video.readyState > 2;
    media.paused = video.paused && !scrubbing;
    if (media.buffering && video.readyState >= 3) {
      media.buffering = false;
      root.classList.remove("is-buffering");
    }
    renderPlayButton();
    renderScrub();
    emit(false);
    // Idle means nothing on screen is changing: release the frame callback
    // instead of burning one per displayed frame.
    if (video.paused && !scrubbing && !media.buffering) return;
    if (!document.hidden) ensureLoop();
  }

  // -------------------------------------------------------------------------
  // Intent
  // -------------------------------------------------------------------------

  function hasMedia() {
    if (!video) return false;
    return !!(video.currentSrc || video.getAttribute("src") || hls);
  }

  function play() {
    if (!video) return Promise.resolve();
    ensureLoop();
    const attempt = video.play();
    if (attempt && typeof attempt.catch === "function") {
      // A refused autoplay is a normal browser answer, not an error state.
      attempt.catch(() => emit(true));
    }
    return attempt || Promise.resolve();
  }

  function pause() {
    if (video && !video.paused) video.pause();
    stopLoop();
  }

  function toggle() {
    if (!video) {
      if (lastSource && SOURCE_TYPES.has(lastSource.type) && !root.classList.contains("is-error")) {
        loadSource(lastSource);
      }
      return;
    }
    if (video.ended || media.ended) replayFromStart();
    else if (video.paused) play();
    else pause();
  }

  function seek(seconds) {
    if (!video || !hasMedia()) return;
    let target = Number(seconds);
    if (!Number.isFinite(target)) return;
    // A live/unseekable stream (empty seekable range, or duration Infinity) does
    // not accept a currentTime assignment: on Chrome it throws, which the catch
    // below turned into a fatal "فایل خراب است" error for a stream that is
    // perfectly fine. Refuse the seek quietly instead; only a genuine assignment
    // failure on a seekable stream is a media error.
    let seekable = false;
    try {
      seekable = !!(video.seekable && video.seekable.length > 0);
    } catch (err) {
      seekable = false;
    }
    if (!seekable) return;
    const total = timeline();
    target = total ? clamp(target, 0, Math.max(0, total - 0.05)) : Math.max(0, target);
    try {
      video.currentTime = target;
    } catch (err) {
      fail("MEDIA");
      return;
    }
    media.currentTime = target;
    renderScrub();
    ensureLoop();
    emit(true);
  }

  function seekBy(delta) {
    if (!video || !hasMedia()) return;
    seek((video.currentTime || 0) + delta);
  }

  function frameStep(direction) {
    const fps = frameRate || FRAME_FALLBACK;
    seekBy(direction / fps);
  }

  function setVolume(value) {
    if (!video) return;
    const next = clamp(Number(value) || 0, 0, 1);
    video.volume = next;
    // Raising the slider is an unambiguous request for sound.
    if (next > 0 && video.muted) video.muted = false;
  }

  function toggleMute() {
    if (!video) return;
    video.muted = !video.muted;
  }

  function setRate(value) {
    if (!video) return;
    const next = clamp(Number(value) || 1, 0.5, 2);
    video.playbackRate = next;
    media.rate = next;
    renderRate();
    emit(true);
  }

  function jumpToLive() {
    if (!video || !liveEdgeGap()) return;
    seek(video.seekable.end(video.seekable.length - 1));
  }

  function toggleFullscreen() {
    if (!fullAvailable) return;
    const request = document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen();
    Promise.resolve(request).catch(() => fail("FULLSCREEN_FAILED"));
  }

  function togglePip() {
    if (!video || btnPip.hidden) return;
    const request = document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture();
    Promise.resolve(request).catch(() => fail("PIP_FAILED"));
  }

  function onFullscreenChange() {
    const active = document.fullscreenElement === root;
    const next = active ? "exitFull" : "full";
    if (btnFull.dataset.icon !== next) {
      btnFull.dataset.icon = next;
      btnFull.replaceChild(icon(next), btnFull.firstChild);
    }
    label(btnFull, active ? "خروج از تمام‌صفحه (F)" : "تمام‌صفحه (F)");
    btnFull.setAttribute("aria-pressed", active ? "true" : "false");
  }

  // -------------------------------------------------------------------------
  // Loading
  // -------------------------------------------------------------------------

  function resetToEmpty(code, notify) {
    loadSeq += 1;
    cancelPending("cancelled");
    detachHls();
    stopPlayback();
    unmountVideo();
    lastError = { code, message: MESSAGES[code], fatal: false, retryable: false };
    media.currentTime = 0;
    media.duration = 0;
    media.buffering = false;
    media.playing = false;
    media.paused = true;
    media.ended = false;
    media.live = cfg.live;
    root.classList.remove("is-ready", "is-buffering", "is-chrome-hidden", "is-ended");
    root.classList.toggle("is-error", code !== "NONE");
    setNotice(MESSAGES[code], code === "NONE" ? null : code, {});
    renderPlayButton();
    renderScrub();
    emit(true);
    if (notify) report(code);
    return state();
  }

  /** Resolve the pending load promise from the outside (teardown, newer load,
   *  fatal hls.js error). */
  function cancelPending(reason) {
    const reject = pendingReject;
    pendingReject = null;
    if (reject) reject(reason);
  }

  function waitForReady(limitMs) {
    return new Promise((resolve, reject) => {
      const listeners = [];
      let done = false;

      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const entry of listeners) entry.node.removeEventListener(entry.type, entry.handler, entry.opts);
        pendingReject = null;
        fn(value);
      };

      const ok = () => finish(resolve, null);
      const bad = () => finish(reject, "media");

      for (const [type, handler] of [["loadeddata", ok], ["canplay", ok], ["error", bad]]) {
        const opts = { once: true };
        video.addEventListener(type, handler, opts);
        listeners.push({ node: video, type, handler, opts });
      }

      const timer = setTimeout(() => finish(reject, "timeout"), limitMs);
      pendingReject = (reason) => finish(reject, reason);
    });
  }

  function mediaErrorCode() {
    if (!video || !video.error) return "MEDIA";
    switch (video.error.code) {
      case 1:
        return "EMPTY_SOURCE";
      case 2:
        return "NETWORK";
      case 3:
        return "MEDIA";
      case 4:
        return "NOT_SUPPORTED";
      default:
        return "UNKNOWN";
    }
  }

  async function settle(seq) {
    let reason = null;
    try {
      await waitForReady(READY_TIMEOUT_MS);
    } catch (err) {
      reason = typeof err === "string" ? err : "unknown";
    }
    if (destroyed || seq !== loadSeq) return state();

    if (reason) {
      if (reason === "cancelled") return state();
      if (reason === "timeout") {
        fail("TIMEOUT");
        return state();
      }
      if (reason === "unknown") {
        fail("UNKNOWN");
        return state();
      }
      fail(mediaErrorCode());
      return state();
    }

    media.buffering = false;
    root.classList.remove("is-buffering", "is-error");
    clearNotice();
    root.classList.add("is-ready");
    readFrameRate();
    renderFrameRate();
    applyWatermark();
    renderPlayButton();
    renderScrub();
    ensureLoop();
    emit(true);

    if (cfg.autoPlay) autoplay();
    return state();
  }

  /**
   * Chrome refuses *unmuted* autoplay in a freshly opened side panel, and a
   * refused play() is what left the preview looking frozen until a click. The
   * honest way through is the one every player uses: start the stream muted so
   * a frame actually moves, then restore sound the moment playback is running.
   * Sound remains the user's choice — a preview the user muted stays muted.
   */
  function autoplay() {
    if (!video) return;
    const keepMuted = media.muted;
    if (!keepMuted) video.muted = true;
    const attempt = video.play();
    if (attempt && typeof attempt.then === "function") {
      attempt
        .then(() => {
          if (!destroyed && video && !keepMuted) video.muted = false;
        })
        .catch(() => emit(true));
    }
  }

  async function loadSource(source) {
    const seq = ++loadSeq;
    cancelPending("cancelled");

    if (!source || typeof source !== "object" || source.type === "none") {
      lastSource = null;
      return resetToEmpty("NONE");
    }
    if (!SOURCE_TYPES.has(source.type)) {
      lastSource = null;
      return resetToEmpty("BAD_SOURCE", true);
    }

    const url = typeof source.url === "string" ? source.url : "";

    detachHls();
    stopPlayback();
    detachVideoSource();
    unmountVideo();
    clearNotice();
    lastSource = source;
    lastError = null;
    media.ended = false;
    media.live = cfg.live;
    media.currentTime = 0;
    media.duration = 0;
    root.classList.remove("is-error", "is-ended", "is-chrome-hidden");

    if (!url) {
      fail("EMPTY_SOURCE");
      return state();
    }

    const node = mountVideo();
    renderLive();
    node.muted = media.muted;
    node.volume = media.volume;
    node.playbackRate = media.rate;
    media.buffering = true;
    root.classList.add("is-buffering");
    emit(true);

    if (source.type === "hls") {
      if (!window.Hls) {
        fail("HLS_MISSING");
        return state();
      }
      if (window.Hls.isSupported && !window.Hls.isSupported()) {
        fail("NOT_SUPPORTED");
        return state();
      }
      // A preview of a finished download plays from OPFS: the playlist and the
      // segment are both blob: URLs and the bytes are already in memory. Those
      // do not need a second thread to be remuxed, and the worker hop is one
      // more resource that can start late on a loaded machine — measured once
      // as a preview that knew its duration but sat at readyState 0. Network
      // playlists keep the worker.
      const local = /^blob:/.test(url);
      const instance = new window.Hls({ enableWorker: !local, lowLatencyMode: false });
      hls = instance;
      let networkRetried = false;
      on(instance, window.Hls.Events.ERROR, (event, data) => {
        if (destroyed || instance !== hls || !data || !data.fatal) return;
        const network = data.type === window.Hls.ErrorTypes.NETWORK_ERROR;
        if (network && !networkRetried) {
          // One silent retry, exactly as specified; the second failure shows.
          networkRetried = true;
          try {
            instance.startLoad();
            return;
          } catch (err) {
            // Fall through and surface it.
          }
        }
        const code = network
          ? "NETWORK"
          : data.type === window.Hls.ErrorTypes.MEDIA_ERROR
            ? "MEDIA"
            : "HLS_FATAL";
        // A fatal error outranks whatever the in-flight settle() would say.
        loadSeq += 1;
        fail(code);
        cancelPending("cancelled");
      });
      instance.attachMedia(node);
      instance.loadSource(url);
      return settle(seq);
    }

    node.src = url;
    return settle(seq);
  }

  function stopPlayback() {
    if (video) {
      try {
        video.pause();
      } catch (err) {
        // Pausing a torn-down element may fail silently.
      }
    }
    media.playing = false;
    media.paused = true;
  }

  function detachHls() {
    if (!hls) return;
    const instance = hls;
    hls = null;
    try {
      instance.stopLoad();
      instance.detachMedia();
      instance.destroy();
    } catch (err) {
      // The instance may already be gone; nothing left to release.
    }
  }

  function retry() {
    if (!lastSource || !SOURCE_TYPES.has(lastSource.type)) return;
    clearNotice();
    root.classList.remove("is-error");
    const source = lastSource;
    Promise.resolve(loadSource(source)).catch(() => fail("UNKNOWN"));
  }

  // -------------------------------------------------------------------------
  // Scrub interaction
  // -------------------------------------------------------------------------

  function ratioFromPointer(event) {
    const box = scrubEl.getBoundingClientRect();
    if (!box.width) return 0;
    const local = event.clientX - box.left;
    return clamp(isRtl() ? 1 - local / box.width : local / box.width, 0, 1);
  }

  function hideBubble() {
    bubbleEl.classList.remove("is-shown");
    bubbleW = 0;
  }

  function previewPointer(event) {
    const total = timeline();
    if (!total) {
      hideBubble();
      return;
    }
    const ratio = ratioFromPointer(event);
    const track = scrubEl.clientWidth;
    // The bubble is centred on the pointer, so near either end half of it would
    // hang outside the frame and be clipped. Keep it inside the track instead;
    // when the track is shorter than the bubble, just centre it. The width is
    // measured once per hover: the readout is tabular, so it only changes with
    // an extra digit, which invalidates the cache for the next pointer move.
    if (!bubbleW) bubbleW = bubbleEl.offsetWidth;
    const x = track > bubbleW ? clamp(ratio * track, bubbleW / 2, track - bubbleW / 2) : track / 2;
    // Logical positioning: the bubble tracks the pointer in both directions.
    bubbleEl.style.setProperty("inset-inline-start", `${x}px`);
    const label = formatTime(ratio * total);
    if (bubbleEl.firstChild.textContent !== label) {
      bubbleW = 0;
      bubbleEl.firstChild.textContent = label;
    }
    bubbleEl.classList.add("is-shown");
  }

  function beginScrub(event) {
    if (!video || !hasMedia() || !timeline()) return;
    scrubbing = true;
    cancelHide();
    root.classList.add("is-scrubbing");
    try {
      scrubEl.setPointerCapture(event.pointerId);
    } catch (err) {
      // Pointer capture is a convenience; dragging still works without it.
    }
    ensureLoop();
    scrubTo(timeFromPointer(event));
  }

  function moveScrub(event) {
    previewPointer(event);
    if (scrubbing) scrubTo(timeFromPointer(event));
  }

  function scrubTo(seconds) {
    const target = Number(seconds);
    if (!video || !Number.isFinite(target)) return;
    try {
      video.currentTime = target;
    } catch (err) {
      return;
    }
    media.currentTime = target;
    renderScrub();
    emit(false);
  }

  function timeFromPointer(event) {
    return ratioFromPointer(event) * timeline();
  }

  function endScrub(event) {
    if (!scrubbing) return;
    scrubbing = false;
    root.classList.remove("is-scrubbing");
    try {
      if (scrubEl.hasPointerCapture(event.pointerId)) scrubEl.releasePointerCapture(event.pointerId);
    } catch (err) {
      // Capture may never have been granted.
    }
    if (media.playing) scheduleHide();
    else stopLoop();
  }

  // -------------------------------------------------------------------------
  // Keyboard
  // -------------------------------------------------------------------------

  function setKeys(open) {
    keysOpen = open;
    keysEl.hidden = !open;
    btnKeys.setAttribute("aria-expanded", open ? "true" : "false");
    btnKeys.classList.toggle("npp-btn--on", open);
    label(btnKeys, open ? "بستن میان‌برها (H)" : "میان‌برها (H)");
    if (open) reveal();
    else scheduleHide();
  }

  function onOutsidePointer(event) {
    if (!keysOpen) return;
    if (keysEl.contains(event.target) || btnKeys.contains(event.target)) return;
    setKeys(false);
  }

  function handleKey(event) {
    const target = event.target;
    const tag = target && target.tagName ? target.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "select" || tag === "textarea" || (target && target.isContentEditable)) return;

    // Space and the arrows on a focused control belong to that control. Every
    // other shortcut still works, so a keyboard user is never locked out.
    const onControl = tag === "button";
    const native = [" ", "arrowleft", "arrowright", "arrowup", "arrowdown", "home", "end", "pageup", "pagedown", "enter"];
    if (onControl && native.includes(String(event.key).toLowerCase())) return;

    let handled = true;
    switch (event.key) {
      case " ":
      case "k":
      case "K":
        toggle();
        break;
      case "ArrowLeft":
        seekBy(-SEEK_STEP);
        break;
      case "ArrowRight":
        seekBy(SEEK_STEP);
        break;
      case "j":
      case "J":
        seekBy(-FAST_STEP);
        break;
      case "l":
      case "L":
        seekBy(FAST_STEP);
        break;
      case ",":
        frameStep(-1);
        break;
      case ".":
        frameStep(1);
        break;
      case "ArrowUp":
        if (video) setVolume(video.volume + VOLUME_STEP);
        break;
      case "ArrowDown":
        if (video) setVolume(video.volume - VOLUME_STEP);
        break;
      case "m":
      case "M":
        toggleMute();
        break;
      case "f":
      case "F":
        toggleFullscreen();
        break;
      case "p":
      case "P":
        togglePip();
        break;
      case "h":
      case "H":
        setKeys(!keysOpen);
        break;
      case "?":
        setKeys(true);
        break;
      case "Escape":
        if (keysOpen) setKeys(false);
        else if (menuOpen) {
          setMenu(false);
          btnRate.focus();
        } else handled = false;
        break;
      case "Home":
        seek(0);
        break;
      case "End":
        seek(timeline());
        break;
      case "PageUp":
        seekBy(30);
        break;
      case "PageDown":
        seekBy(-30);
        break;
      default:
        if (/^[0-9]$/.test(event.key)) seek(timeline() * (Number(event.key) / 10));
        else handled = false;
    }

    if (handled) {
      event.preventDefault();
      reveal();
    }
  }

  /** Shortcuts fire only when the player owns focus or the pointer is over it,
   *  so the panel's own keys are never hijacked. */
  function onWindowKeydown(event) {
    if (destroyed || !video || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const active = document.activeElement;
    const focused = !!active && (active === root || root.contains(active));
    let hovered = false;
    try {
      hovered = typeof root.matches === "function" && root.matches(":hover");
    } catch (err) {
      hovered = false;
    }
    if (!focused && !hovered) return;
    handleKey(event);
  }

  function setMenu(open) {
    menuOpen = open;
    menuEl.hidden = !open;
    btnRate.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      reveal();
      const current = rateButtons[Math.max(0, RATES.indexOf(media.rate))];
      if (current) current.focus();
    }
  }

  function onMenuKey(event) {
    if (event.key !== "Escape" || !menuOpen) return;
    event.stopPropagation();
    setMenu(false);
    btnRate.focus();
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  on(btnPlay, "click", toggle);
  on(btnBack5, "click", () => seekBy(-SEEK_STEP));
  on(btnFwd5, "click", () => seekBy(SEEK_STEP));
  on(btnPrevFrame, "click", () => frameStep(-1));
  on(btnNextFrame, "click", () => frameStep(1));
  on(btnEdge, "click", jumpToLive);
  on(btnMute, "click", toggleMute);
  on(btnPip, "click", togglePip);
  on(btnFull, "click", toggleFullscreen);
  on(btnKeys, "click", () => setKeys(!keysOpen));
  on(btnRate, "click", () => setMenu(!menuOpen));
  on(menuEl, "keydown", onMenuKey);
  for (const button of rateButtons) {
    on(button, "click", () => {
      setRate(Number(button.dataset.rate));
      setMenu(false);
      btnRate.focus();
    });
  }
  on(volEl, "input", () => setVolume(volEl.value));
  on(volEl, "change", () => setVolume(volEl.value));
  on(retryBtn, "click", () => {
    if (retryHandler) retryHandler();
  });
  on(replayBtn, "click", () => {
    if (replayHandler) replayHandler();
  });

  on(scrubEl, "pointerdown", (event) => {
    if (event.button) return;
    beginScrub(event);
  });
  on(scrubEl, "pointermove", moveScrub);
  on(scrubEl, "pointerup", endScrub);
  on(scrubEl, "pointercancel", endScrub);
  on(scrubEl, "pointerleave", () => {
    if (!scrubbing) hideBubble();
  });
  on(scrubEl, "keydown", (event) => {
    // The slider keeps its own arrow keys, which is why it is a real slider.
    const total = timeline();
    let handled = true;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        seekBy(-SEEK_STEP);
        break;
      case "ArrowRight":
      case "ArrowUp":
        seekBy(SEEK_STEP);
        break;
      case "Home":
        seek(0);
        break;
      case "End":
        seek(total);
        break;
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  on(stageEl, "pointerdown", (event) => {
    if (event.target !== video) return;
    if (!hasMedia()) return;
    if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
    toggle();
  });
  on(root, "pointermove", reveal);
  on(root, "pointerdown", reveal);
  on(root, "focusin", reveal);
  on(window, "keydown", onWindowKeydown);
  on(window, "pointerdown", onOutsidePointer, true);
  on(document, "visibilitychange", onVisibility);
  on(document, "fullscreenchange", onFullscreenChange);

  if (!pipAvailable) btnPip.hidden = true;
  if (!fullAvailable) btnFull.hidden = true;
  root.tabIndex = -1;
  root.setAttribute("aria-keyshortcuts", KEYSHORTCUTS);
  setTitle(cfg.title);
  renderPlayButton();
  renderAudio();
  renderRate();
  renderFrameRate();
  renderScrub();
  applyWatermark();

  // -------------------------------------------------------------------------
  // Watermark — attached only when the panel asks for it
  // -------------------------------------------------------------------------

  function applyWatermark() {
    if (cfg.watermark && video && video.parentNode && !mark) {
      mark = attachWatermark(video, {});
    } else if (!cfg.watermark && mark) {
      mark.destroy();
      mark = null;
    } else if (mark && typeof mark.refresh === "function") {
      mark.refresh();
    }
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  return {
    /** Load a source descriptor. Resolves once a frame is ready to show; every
     *  failure is reported through onError and the visible error state. */
    async load(source) {
      if (destroyed) return state();
      try {
        return await loadSource(source);
      } catch (err) {
        fail("UNKNOWN");
        return state();
      }
    },
    play,
    pause,
    toggle,
    seek,
    seekBy,
    setVolume,
    toggleMute,
    setRate,
    setWatermark(enabled) {
      cfg.watermark = !!enabled;
      applyWatermark();
    },
    setTitle,
    element() {
      return video;
    },
    state,
    /** Stop, release hls.js, detach the element's source. Object URLs handed
     *  in by the panel are left alone — they are not ours to revoke. */
    unload() {
      lastSource = null;
      resetToEmpty("NONE");
      detachVideoSource();
      if (mark && typeof mark.hide === "function") mark.hide();
    },
    /** Full teardown: every listener, timer, frame callback and node goes. */
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelPending("cancelled");
      stopLoop();
      cancelHide();
      detachHls();
      for (const entry of dispose) {
        if (typeof entry === "number") clearTimeout(entry);
        else if (entry && entry.node) entry.node.removeEventListener(entry.type, entry.handler, entry.opts);
      }
      dispose.length = 0;
      if (mark) {
        try {
          mark.destroy();
        } catch (err) {
          // The watermark may already be gone with its host.
        }
        mark = null;
      }
      if (video) {
        stopPlayback();
        video.removeAttribute("src");
        try {
          video.load();
        } catch (err) {
          // Same as unload(): the reference is dropped either way.
        }
      }
      if (root.parentNode) root.parentNode.removeChild(root);
      video = null;
      lastSource = null;
    },
  };
}
