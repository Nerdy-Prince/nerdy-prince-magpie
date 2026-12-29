#!/usr/bin/env node
// A proven dead address (not simply a missing preview) moves out of the main list —
// below a divider, dimmed and folded — while a working source stays up top.
// Nothing may be lost, and the move must be reversible: a source that becomes
// reachable again must climb back into the main list.
import {
  BASE_URL, startFixtureServer, resetServer, launch, openSidePanel,
  closePage, kill,
} from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "fail"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

// Read the whole list out of the panel: each row's key, whether it is stamped
// as a shelf row, whether it is visibly folded, and whether the divider exists.
const READ = `(() => {
  const list = document.getElementById('items');
  const rows = [...list.querySelectorAll('li.item')];
  return {
    rows: rows.map(r => ({
      key: r.dataset.key,
      aside: r.classList.contains('is-aside'),
      hidden: r.hidden,
      gone: r.classList.contains('is-gone'),
      title: (r.querySelector('.item__title') || {}).textContent || '',
      url: (r.querySelector('.item__title') || {}).title || '',
    })),
    divider: !!list.querySelector('li.divider'),
    dividerText: (list.querySelector('.divider__text') || {}).textContent || '',
    toggle: (() => {
      const t = document.getElementById('unavailable-toggle');
      return t ? { hidden: t.hidden, text: t.textContent, pressed: t.getAttribute('aria-pressed') } : null;
    })(),
  };
})()`;

let browser = null;
let server = null;
try {
  server = await startFixtureServer();
  await resetServer();
  browser = await launch();

  const pageUrl = `${BASE_URL}/pages/shelf.html`;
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

  // Both videos must be detected (the good one and the dead one).
  let items = [];
  for (let i = 0; i < 40; i++) {
    const res = await panel.evaluate(`return await chrome.runtime.sendMessage({ type: 'GET_SCAN', tabId: ${tabId} });`);
    items = (res && res.items) || [];
    if (items.some((x) => /sample\.mp4/.test(x.url || "")) && items.some((x) => /not-there/.test(x.url || ""))) break;
    await sleep(500);
  }
  check(
    "both videos are detected (a working one and a dead one)",
    items.some((x) => /sample\.mp4/.test(x.url || "")) && items.some((x) => /not-there/.test(x.url || "")),
    items.map((x) => x.url).join(", ")
  );

  // Wait for the panel to settle: the dead URL is marked gone by its 404, the
  // working one keeps its picture and stays up.
  let state = null;
  for (let i = 0; i < 60; i++) {
    state = await panel.evalSync(READ);
    const dead = state.rows.find((r) => /not-there/.test(r.url));
    const good = state.rows.find((r) => /sample\.mp4/.test(r.url));
    if (dead && dead.aside && good && !good.aside) break;
    await sleep(500);
  }

  console.log("  rows:", JSON.stringify(state.rows.map((r) => ({ url: r.url, aside: r.aside, hidden: r.hidden, gone: r.gone }))));

  const good = state.rows.find((r) => /sample\.mp4/.test(r.url));
  const dead = state.rows.find((r) => /not-there/.test(r.url));

  check("the working source is still in the main list", !!good && !good.aside, JSON.stringify(good));
  check("the dead source is moved onto the shelf", !!dead && dead.aside, JSON.stringify(dead));
  check("the panel keeps both finds (nothing is lost)", state.rows.length === 2, `${state.rows.length} row(s)`);
  check("the divider separates the two groups", state.divider, JSON.stringify(state));

  await panel.evaluate(`return await chrome.runtime.sendMessage({type:'RESCAN',tabId:${tabId}});`);
  const rescanned = await panel.evaluate(`return await chrome.runtime.sendMessage({type:'GET_SCAN',tabId:${tabId}});`);
  check("a DOM rescan does not revive a missing file", rescanned.items.some(i => /not-there/.test(i.url) && i.status === "gone"));

  // The shelf folds away by default when the main list has content.
  check(
    "the shelf is folded by default",
    !!dead && dead.hidden === true,
    `dead.hidden=${dead && dead.hidden}`
  );
  check(
    "the fold control is offered and marked collapsed",
    !!state.toggle && state.toggle.hidden === false && state.toggle.pressed === "false",
    JSON.stringify(state.toggle)
  );

  // Unfold it: the dead row must appear, still on the shelf.
  await panel.evaluate(`document.getElementById('unavailable-toggle').click(); return true;`);
  await sleep(400);
  state = await panel.evalSync(READ);
  const deadOpen = state.rows.find((r) => /not-there/.test(r.url));
  check(
    "unfolding reveals the dead row on the shelf",
    !!deadOpen && deadOpen.aside && deadOpen.hidden === false,
    JSON.stringify(deadOpen)
  );
  check(
    "the fold control now reads as expanded",
    !!state.toggle && state.toggle.pressed === "true",
    JSON.stringify(state.toggle)
  );

  // Reversibility: point the dead element at a real stream. Its URL changes, so
  // it is a NEW item — but the point is that a reachable source is NOT parked.
  // The stronger check is the reverse direction (a parked source promoted): do
  // that by folding the shelf back and then making the parked item's preview
  // succeed. Here we prove the reachable half directly.
  await page.evaluate(`window.__revive(); return true;`);
  let revived = null;
  for (let i = 0; i < 40; i++) {
    const res = await panel.evaluate(`return await chrome.runtime.sendMessage({ type: 'GET_SCAN', tabId: ${tabId} });`);
    const list = (res && res.items) || [];
    if (list.some((x) => /hls_ts/.test(x.url || ""))) {
      revived = await panel.evalSync(READ);
      if (revived.rows.some((r) => /hls_ts/.test(r.url) && !r.aside)) break;
    }
    await sleep(500);
  }
  check(
    "a source that becomes reachable is listed in the MAIN list, not the shelf",
    !!revived && revived.rows.some((r) => /hls_ts/.test(r.url) && !r.aside),
    revived ? JSON.stringify(revived.rows.map((r) => ({ url: r.url, aside: r.aside }))) : "never detected"
  );

  await closePage(browser, page);
  await closePage(browser, panel);
} catch (e) {
  check("the shelf harness ran to completion", false, (e && e.stack) || String(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) kill(server);
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall shelf checks passed");
process.exit(failures ? 1 : 0);
