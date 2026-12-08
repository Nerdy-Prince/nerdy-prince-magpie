# Magpie — Video & Stream Grabber — Changelog

All notable changes are recorded here, newest first.
Format loosely follows [Keep a Changelog](https://keepachangelog.com/).

## 3.1.0 — 2026-12-08 — Preview & Lifecycle

A correctness pass on the preview player and on how videos are tracked while a
page keeps loading and playing.

### Fixed
- **The hover preview played, then vanished (the big one).** The preview window
  is placed *outside* its row, clear of the action buttons, but the pointer guard
  tested the row's own rectangle — so the moment the user drifted toward the
  picture to watch it, the window closed. There is now a single presence model:
  the row, the window, and the gap between them all count as "still watching",
  and reaching a control is no longer a reason to leave. Reproduced against a
  real HLS source and verified across a full pointer drift.
- **Lost detections under concurrent load.** Every sighting did a
  read-modify-write of the tab's scan results, and webRequest fires them one per
  request. Two overlapping sightings read the same snapshot, so the second write
  silently discarded the first — genuine finds were dropped, and a 403/404 could
  be stepped over by a later write. Scan mutations are now serialized per tab, so
  nothing is lost and dead-URL verdicts always land. Locked by a test.
- **A post-response abort marked healthy URLs as dead.** The classic MSE facade
  aborts a range read *after* the 200 arrived; that abort was read as the URL
  dying, striking live rows through. A request that already answered is now
  excluded from the dead-URL verdict.
- **Preview did not start playing (frozen first frame).** Chrome refuses unmuted
  autoplay in a fresh side panel, so the preview sat still until a click. It now
  starts muted and restores sound the moment playback is running; a preview the
  user muted stays muted.
- **Unreachable rows were not visibly marked.** The `is-gone` state was toggled
  in JS but had no styling. Dead rows are now struck through, dimmed, grayscaled,
  dashed-bordered and sorted to the bottom.
- **Dead rows were still action-able.** Opening the screening room on a gone
  item, or leaving it open when its URL died mid-watch, is now refused/closed.
- **The fullscreen button was a dead control** in the side panel, where the
  Fullscreen API is refused; it now appears only where fullscreen is available.
- **List flicker.** A burst of scan writes re-rendered the whole list once per
  write; renders are now coalesced to one per frame.

### Changed
- Test count: **139** (was 137).

---

## 3.0.0 — 2026-12-08 — Magpie

Renamed from *NerdyPrince Video Grabber* to **Magpie**; interface rebuilt; a set of
correctness bugs fixed and locked by tests.

### Fixed
- **Lost download completion.** The download→job handoff lived in an in-memory map, so a
  service-worker eviction during a download left the job stuck on `finalizing`. The mapping is
  now persisted in `storage.session` and reconciled on every wake.
- **DNR rule-id collision after a service-worker restart.** The counter reset to 1 while session
  rules persisted, so `addRules` rejected the batch and the media fetch lost its Referer. The
  counter is now seeded past any existing rule.
- **Split-audio resume collision.** Video and audio segment indices were written to the same
  map, so an audio index overwrote the video index; audio resume was always empty. Both are now
  namespaced end to end.
- **A stalled response body never timed out** — the timeout covered headers only. Every body
  read now has an idle ceiling.
- **An injected `fetch` was silently ignored**, so the tests hit the real network.
- **A failed segment did not stop the pool**; it drained the remaining queue first.
- **The OPFS sidecar was rewritten in full per write** (O(n²) JSON); now debounced.
- Detection: shadow roots are observed for late media; DRM poll timers stop when their element
  leaves the DOM; reported/timing sets are bounded; the `sendMessage` rejection is caught.

### Changed
- **New interface — “Aviary”.** Deep-space shell, one iridescent feather accent, glassy cards, a
  live spectral rail. New token set; light and dark themes.
- **Manifest tightened:** removed the over-broad `web_accessible_resources`; dropped the
  redundant `activeTab`; added the 32px icon; correct CSP.
- **Accessibility:** the preview is a `role="dialog"` with focus return; job rails are
  `role="progressbar"`; non-previewable peeks leave the tab order; the scan summary is a live
  region.
- **Performance:** row interaction is delegated once to the list instead of six listeners per
  row.
- The internal OPFS root is now `magpie` (was `videograbber`).

### Added
- `.github/workflows/ci.yml`: lint + unit tests on push and PR.
- `tools/lint.mjs`: syntax, extension-list drift, manifest, and MV3 (no remote code/eval).
- `tests/store.test.mjs` (real OPFS store via a Filesystem shim), `tests/drm.test.mjs`
  (DRM classification, manifest, DNR restart-safety, handoff persistence),
  `tests/hardening.test.mjs` (timeouts, injected fetch, fast-fail, torn tail).
- Test count: **137** (was 110).

---

## 2.1.0 — 2026-11-18 — Signal Deck

Side panel, live HLS recording, audio merging. See the git tag `v2.1.0` for the full note.
