#!/usr/bin/env node
// The on-page controls must be ANCHORED to the video's own corners, like the
// Telegram GIF bridge's button — not floating over the picture. This test
// proves it in a real browser: it reads the overlay host (which the content
// script pins to the video rectangle) and the two corner boxes out of the open
// shadow root, then MOVES and RESIZES the video and checks that
//   * Record stays at the video's bottom-LEFT,
//   * Download stays at the video's bottom-RIGHT,
// after the picture moves under the controls.
import {
  BASE_URL, startFixtureServer, resetServer, launch, closePage, kill,
} from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "fail"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

// Read the video box, the overlay host box, and the two corner boxes, all in
// viewport coordinates so they are directly comparable.
const READ = `(() => {
  const v = document.getElementById('v');
  const host = document.querySelector('[data-np-magpie="overlay"]');
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom }; };
  const out = { video: box(v) };
  if (host) {
    out.host = box(host);
    const sr = host.shadowRoot;
    const left = sr && sr.querySelector('.corner--left');
    const right = sr && sr.querySelector('.corner--right');
    const rec = sr && sr.querySelector('button.rec');
    const dl = sr && sr.querySelector('button.dl');
    const toggle = sr && sr.querySelector('button.toggle');
    if (left) out.recCorner = box(left);
    if (right) out.dlCorner = box(right);
    if (rec) out.rec = box(rec);
    if (dl) out.dl = box(dl);
    if (toggle) out.toggle = box(toggle);
  }
  return out;
})()`;

// How far a point is from a target corner, in px.
const near = (a, b, tol) => Math.abs(a - b) <= tol;

let browser = null;
let server = null;
try {
  server = await startFixtureServer();
  await resetServer();
  browser = await launch();

  const pageUrl = `${BASE_URL}/pages/geometry.html`;
  const page = await browser.newPage(pageUrl);
  await page.goto(pageUrl);
  await sleep(1200);

  // The overlay host must appear (the video is 480x270, over the size gate).
  await page
    .waitFor("document.querySelector('[data-np-magpie=\"overlay\"]') !== null", {
      timeoutMs: 8000,
      label: "the overlay host to attach",
    })
    .catch(() => {});

  let g = await page.evalSync(READ);
  check("the overlay host is attached", !!g.host, JSON.stringify(g).slice(0, 160));

  if (!g.host) throw new Error("no overlay host; cannot test anchors");

  // 1. The frame covers the video exactly.
  check(
    "the frame is pinned to the video's rectangle",
    near(g.host.x, g.video.x, 2) && near(g.host.y, g.video.y, 2) &&
      near(g.host.w, g.video.w, 2) && near(g.host.h, g.video.h, 2),
    `host=${JSON.stringify(g.host)} video=${JSON.stringify(g.video)}`
  );

  // 2. Record hugs the bottom-left, Download the bottom-right.
  check(
    "Record sits at the video's BOTTOM-LEFT",
    g.recCorner &&
      near(g.recCorner.x, g.video.x, 14) &&
      near(g.recCorner.b, g.video.b, 14),
    `recCorner=${JSON.stringify(g.recCorner)} video=${JSON.stringify(g.video)}`
  );
  check(
    "Download sits at the video's BOTTOM-RIGHT",
    g.dlCorner &&
      near(g.dlCorner.r, g.video.r, 14) &&
      near(g.dlCorner.b, g.video.b, 14),
    `dlCorner=${JSON.stringify(g.dlCorner)} video=${JSON.stringify(g.video)}`
  );
  check(
    "Record is the left button and Download the right one",
    g.rec && g.dl && g.rec.x + g.rec.w <= g.dl.x + 1,
    `rec.x=${g.rec && g.rec.x} dl.x=${g.dl && g.dl.x}`
  );

  // 3. MOVE the video: the controls must follow it exactly.
  const before = g;
  await page.evaluate(`window.__move(150, 220); true`);
  await sleep(500);
  g = await page.evalSync(READ);
  const dx = g.video.x - before.video.x;
  const dy = g.video.y - before.video.y;
  check(
    "the video actually moved",
    Math.abs(dx) > 40 && Math.abs(dy) > 40,
    `moved by (${Math.round(dx)}, ${Math.round(dy)})`
  );
  check(
    "the frame followed the video after it moved",
    near(g.host.x, g.video.x, 2) && near(g.host.y, g.video.y, 2),
    `host=(${Math.round(g.host.x)},${Math.round(g.host.y)}) video=(${Math.round(g.video.x)},${Math.round(g.video.y)})`
  );
  check(
    "Record is STILL at the video's bottom-left after it moved",
    near(g.recCorner.x, g.video.x, 14) && near(g.recCorner.b, g.video.b, 14),
    `recCorner=${JSON.stringify(g.recCorner)} video=${JSON.stringify(g.video)}`
  );
  check(
    "Download is STILL at the video's bottom-right after it moved",
    near(g.dlCorner.r, g.video.r, 14) && near(g.dlCorner.b, g.video.b, 14),
    `dlCorner=${JSON.stringify(g.dlCorner)} video=${JSON.stringify(g.video)}`
  );

  // 4. RESIZE the video: the corners must stay welded to the NEW corners.
  await page.evaluate(`window.__size(720, 405); true`);
  await sleep(500);
  g = await page.evalSync(READ);
  check(
    "the video actually resized",
    near(g.video.w, 720, 4) && near(g.video.h, 405, 4),
    `video size=${Math.round(g.video.w)}x${Math.round(g.video.h)}`
  );
  check(
    "the frame resized with the video",
    near(g.host.w, g.video.w, 2) && near(g.host.h, g.video.h, 2),
    `host size=${Math.round(g.host.w)}x${Math.round(g.host.h)}`
  );
  check(
    "Record held the video's bottom-left through the resize",
    near(g.recCorner.x, g.video.x, 14) && near(g.recCorner.b, g.video.b, 14),
    `recCorner=${JSON.stringify(g.recCorner)} video=${JSON.stringify(g.video)}`
  );
  check(
    "Download held the video's bottom-right through the resize",
    near(g.dlCorner.r, g.video.r, 14) && near(g.dlCorner.b, g.video.b, 14),
    `dlCorner=${JSON.stringify(g.dlCorner)} video=${JSON.stringify(g.video)}`
  );

  // 5. The controls must not sit in the middle of the picture.
  check(
    "neither control sits mid-picture",
    g.rec.y > g.video.y + g.video.h * 0.6 && g.dl.y > g.video.y + g.video.h * 0.6,
    `rec.y=${Math.round(g.rec.y)} dl.y=${Math.round(g.dl.y)} video.y+h=${Math.round(g.video.y + g.video.h)}`
  );

  // 6. The master toggle must NOT sit on the player's own control bar (the
  // bottom strip) nor overlap the two action buttons — it lives at the top.
  check(
    "the master toggle sits at the video's TOP, clear of the player controls",
    g.toggle && g.toggle.y <= g.video.y + 16,
    `toggle.y=${g.toggle && Math.round(g.toggle.y)} video.y=${Math.round(g.video.y)}`
  );
  check(
    "the master toggle is horizontally centred and does not overlap the action buttons",
    g.toggle &&
      near(g.toggle.x + g.toggle.w / 2, g.video.x + g.video.w / 2, 24) &&
      g.toggle.y + g.toggle.h <= g.rec.y,
    `toggle=${JSON.stringify(g.toggle)} rec.y=${g.rec && Math.round(g.rec.y)}`
  );
  check(
    "the master toggle is small but still a comfortable tap target",
    g.toggle && g.toggle.w >= 24 && g.toggle.h >= 24,
    g.toggle ? `${Math.round(g.toggle.w)}x${Math.round(g.toggle.h)}` : "no toggle"
  );

  // 7. The toggle must survive a move and a resize exactly like the corners.
  await page.evaluate(`window.__size(360, 202); true`);
  await sleep(500);
  g = await page.evalSync(READ);
  check(
    "the master toggle stays at the top after a resize",
    g.toggle && g.toggle.y <= g.video.y + 16 && near(g.toggle.x + g.toggle.w / 2, g.video.x + g.video.w / 2, 24),
    `toggle=${JSON.stringify(g.toggle)} video=${JSON.stringify(g.video)}`
  );

  // 8. The cluster must appear ONLY when the video is basically filling the
  // view. A chip lingering over a half-scrolled-away video looked cheap; the
  // frame carries data-show="0" then.
  const showOf = async () =>
    await page.evalSync(
      `(() => { const h = document.querySelector('[data-np-magpie="overlay"]'); return h && h.shadowRoot.querySelector('.frame').getAttribute('data-show'); })()`
    );
  // Make the video comfortably small & fully in view first.
  await page.evaluate(`window.__scroll(0); window.__move(40, 60); window.__size(480, 270); true`);
  await sleep(600);
  check("the cluster is shown while the video fills the view", (await showOf()) === "1", `data-show=${await showOf()}`);
  // Scroll it half out of the top of the window → it must fade away.
  await page.evaluate(`window.__scroll(260); true`);
  await sleep(700);
  check("the cluster is hidden once the video is half scrolled away", (await showOf()) === "0", `data-show=${await showOf()}`);
  check(
    "the hidden cluster is not interactive (pointer-events off)",
    await page.evalSync(
      `(() => { const h = document.querySelector('[data-np-magpie="overlay"]'); const f = h.shadowRoot.querySelector('.frame'); return getComputedStyle(f).pointerEvents === 'none'; })()`
    )
  );
  // Bring it fully back into view → it returns.
  await page.evaluate(`window.__scroll(0); true`);
  await sleep(700);
  check("the cluster returns when the video is back in full view", (await showOf()) === "1", `data-show=${await showOf()}`);

  await closePage(browser, page);
} catch (e) {
  check("the anchors harness ran to completion", false, (e && e.stack) || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) kill(server);
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall anchor checks passed");
process.exit(failures ? 1 : 0);
