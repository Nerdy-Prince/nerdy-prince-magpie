# Magpie — Video & Stream Grabber — Changelog

All notable changes are recorded here, newest first.
Format loosely follows [Keep a Changelog](https://keepachangelog.com/).

## 3.9.0 — YouTube support

- Add a dedicated YouTube detection and download system: the top watch page reports its media ID and public player response; public metadata is resolved from the page's own origin without cookies or login bypass.
- Show one YouTube row (YT badge) with quality options (1080p–144p, H.264) and a separate AAC audio track; direct non-DRM H.264/AAC tracks are preferred (WebM/VP9, cipher-only and OTF formats are skipped).
- Download video and AAC tracks concurrently with byte-range verification and retries, remux them losslessly into one MP4, and verify both tracks after merging.
- Both the panel quality selector and the on-page one-click Download button start YouTube jobs; one-click chooses the highest available quality. Signed media URLs stay in memory and are never saved in scan rows or jobs; retries fetch fresh metadata.
- Keep the existing generic media detector unchanged for other sites.

## 3.8.8 — X timeline one-click

- Match blob players to the exact X media ID before considering page-wide preloads. Reject ambiguous matches and opaque segment URLs instead of starting a partial download.

## 3.8.7 — X media selection

- Exclude timestamped X audio/video segments and init files from detection. Resolve fragment clicks against a unique same-media master and keep progressive MP4s available.

## 3.8.6 — 2026-12-28 — Live HLS recording

- Wait for the first complete segment on a newly started live playlist. Refresh a sliding window on 404/410 with bounded retries. Report sequence gaps instead of throwing an undefined-variable error.
- Preserve the selected panel quality, interrupt pending polls on Stop and finalize complete segments. Surface close errors rather than reporting success.
- `npm run test:live` exercises the panel button and one-click message path, manual stop, and audio/video decoding with ffprobe and ffmpeg.

## 3.8.5 — 2026-12-28 — One-click quality and queue stability

- Check nearby detected HLS masters for the selected rendition and use the panel's best variant when possible. Missing or inaccessible masters can still limit available tracks.
- Reconcile live and stored progress, keep a single rail, show bytes for unknown lengths and reserve 100% for saved files.
- Keep playable rows visible after thumbnail failures. Prioritize active transfers, fold older history and put technical errors behind expandable details.
- `npm run test:queue` exercises split audio, adaptive quality and stale progress. Requires `ffprobe` on PATH.

## 3.8.4 — 2026-12-28 — Reliability pass: capture, retries, Range identity, local/VPN endpoint safety, panel ordering

### Fixed
- **Recording (`MediaRecorder` + offscreen sink)**
  - Chunks carry explicit sequence numbers and are written in order; duplicate, out-of-order or
    malformed chunks are rejected instead of silently dropped.
  - The chunk counter only advances after the offscreen write is acknowledged; a failed write or
    close poisons the capture and cannot be reported as a saved file.
  - The final `dataavailable` flush is awaited before `CAPTURE_CLOSE`; the recorder stop event and
    error path are handled once; track-end auto-finalizes the recording.
- **Downloads and retries**
  - Request retry sleeps now honour external abort immediately; a retry budget deadline stops
    retries before the next wait.
  - Long `Retry-After` values (e.g. an hour) are no longer clamped to 20s into a busy retry loop;
    they fail explicitly with the requested wait attached.
  - `Content-Range` parsing supports standard `bytes start-end/total` and `bytes=start-end/total`;
    resume/tail requests reject rewound/duplicate ranges and a server that ignores Range while
    filling a short tail instead of corrupting the output.
  - Live HLS refuses a playlist whose `MEDIA-SEQUENCE` moves backwards and reports sequence gaps.
- **Local/VPN-like endpoints**
  - New `core/network-policy.mjs` gates media candidates: local/non-media services (VPN/proxy
    control planes, JSON APIs, HTML) are never promoted into the scan even if their path ends in a
    media extension; real local media on any port is still accepted.
  - The panel settings expose optional exact local endpoint exceptions (for example a custom local
    CDN) without scanning ports or changing global proxy settings.
  - `NETWORK_STATUS` reports VPN/proxy state honestly as `unknown` (Magpie does not inspect system
    proxy or local ports).
- **Panel/state consistency**
  - `GET_SCAN`/`GET_JOBS` responses are versioned and out-of-order/older responses no longer clear
    the last good list; invalid replies are ignored.
  - Jobs carry a revision; late progress/segment events cannot resurrect a finished job.
  - A completed navigation triggers a bounded follow-up rescan, closing the post-restart empty-panel
    race.
  - Child HLS playlists under a known master are suppressed synchronously (including same-folder
    `master.m3u8` + `video.m3u8`), while reachable sources remain in the main list even if their
    thumbnail is still being grabbed.
- **Overlay visibility** re-evaluates on scroll and hides controls when the video is half scrolled
  out of view.

### Tests
- Unit suite now **193 passing** (including local endpoint policy, retry abort/deadline/long
  Retry-After, Range identity, live sequence rollback).
- Browser e2e: capture (sequence/duplicate/malformed/failure paths), local-policy, smoke, anchors,
  shelf, split-audio, audio, and full acceptance suite pass in Chrome for Testing 159.

## 3.8.3 — 2026-12-22 — No more "sound but no picture": audio renditions never become the download

Follow-up pass after real-use feedback: a downloaded file played sound but showed no picture.
The saved file was traced to X's separate audio rendition playlist
(`.../pl/mp4a/128000/<hash>.m3u8`), which one-click had picked instead of the full video playlist.

### Fixed
- **Audio rendition playlists are no longer treated as videos.**
  - `core/hls.mjs` gains `isAudioRenditionUrl()` (recognises `/audio/`, `/mp4a/`, `audio.m3u8`,
    `mp4a-128k.m3u8`, X's `/pl/mp4a/128000/x.m3u8`, …).
  - The service worker flags such rows (`audioRendition`), excludes them from one-click target
    ranking, and when an element/row points at an audio rendition it resolves to the full video
    playlist sharing the same media id (or an ancestor folder) instead.
  - The panel hides audio-rendition rows whenever a non-audio HLS playlist from the same stream
    group exists, and labels a standalone one as audio.
  - A truly standalone audio-rendition playlist is resolved by the engine as `audio`, so it saves
    as `.m4a` instead of a picture-less `.mp4`.
- **Converters refuse to silently drop the video track.**
  - `convertTsToMp4` throws when the TS carried a video PID/unsupported video codec (e.g. HEVC)
    and no video track could be produced — the original `.ts` is kept instead of an audio-only MP4.
  - `remuxMp4ToPlain` throws when a declared video or audio track yielded no samples instead of
    writing a single-track file.
  - `verifyAndConvert` downgrades a final MP4 that contains only an audio track to `.m4a`
    (never delivered as a "video" with no picture).

- **Stalled thumbnail grabs no longer block the rest of the list.** The preview prep queue
  now races each frame grab against a hard deadline, so a stuck source always releases its
  slot and later rows (a split-audio master included) appear instead of waiting forever.

### Tests
- Unit suite now **183 passing**: audio-rendition URL heuristic, one-click resolving an audio
  rendition to the full playlist, ranking never preferring audio, standalone audio rendition
  saved as `.m4a`, HEVC TS conversion refusal, and fragmented-MP4 remux refusing a dropped
  video track.
- E2E download checks now assert every converted output carries a real `video` stream, and the
  split-audio check asserts the audio rendition playlist is never listed as a row.

## 3.8.2 — 2026-12-22 — No more `VERIFY_FAILED: no moov box`; one-click really picks the clicked video; stale-context errors handled

Follow-up pass after real-use feedback: downloads failed with `VERIFY_FAILED · output failed
verification: no moov box`, one-click still sometimes grabbed another video, and reloading the
extension produced `Extension context invalidated`.

### Fixed
- **`VERIFY_FAILED: no moov box` eliminated.** Verification used to run *before* the TS/fMP4
  remuxer, so an HLS/DASH download whose container was MPEG-TS, fragmented MP4, or a bare
  fMP4 segment was judged on its raw bytes (which have no top-level `moov`) and failed. The
  offscreen worker now sniffs the real container first (`core/sniff.mjs`):
  - MPEG-TS → verified as TS → remuxed to plain MP4;
  - fMP4 with its init (`moov` + `moof`) → verified → rewritten to plain MP4;
  - plain MP4 → verified in place;
  - bare fMP4 fragment (no `moov`) or an HTML error page → a clear message (and fragments are
    never offered as rows or picked by one-click in the first place).
  Streaming verification also reuses one `File` snapshot, so walking thousands of boxes is fast.
- **One-click Download picks the clicked player.** The resolver no longer tokenises the whole
  page URL or the shared page title (a post/author id or a common title could match every row
  and fall back to "newest"). It ranks element-specific evidence (exact URL → recent media
  resources captured around `play` → remembered binding incl. session storage across SW
  eviction → media-id shared with the poster/data-*/blob URL → element label → play-time/
  duration match → frame), and when nothing proves ownership it runs a short play probe; an
  ambiguous multi-stream tab is refused with a message instead of guessing. A remembered
  per-element binding wins over newer unrelated rows. Clicking a player whose `src` is a
  fragment resolves to the playlist beside it.
- **`Extension context invalidated` handled cleanly.** Content scripts (`detect.js`,
  `overlay.js`) and the panel now detect a stale extension context, stop their timers/UI, and
  tell the user in Persian to refresh the page / reopen the panel instead of surfacing the raw
  English exception. All `lastError` reads are guarded (they can throw in an orphaned script).
- **Overly aggressive URL dedupe fixed (again, safely).** Only known signing parameters
  (`token`, `sig`, `expires`, `x-amz-*`, …) are dropped; any other query parameter is kept even
  when its value looks like an opaque hash, so two `?media=<hash>` videos never merge.

### Tests
- Unit suite now **176 passing** (new tests for fragmented-MP4 verification/sniffing, fragment
  filename detection, opaque query dedupe, shared page-title refusal, remembered bindings,
  shared page-id rejection, fragment→playlist resolution).
- Real-Chromium e2e: smoke (10/10), feed placeholders (12/12), downloads (42/42 — TS, fMP4 and
  AES-128 all convert to plain playable MP4 and decode identically).

## 3.8.1 — 2026-12-22 — Faster downloads, smaller stalls, and one-click picks the right video

Follow-up pass after real-use feedback: downloads still felt sluggish with occasional multi-second
hangs, and the on-page one-click Download button sometimes saved a different video than the one
clicked.

### Fixed
- **One-click Download picks the clicked player, not another video on the page.**
  The overlay now sends a stable `blobKey` (media id from poster/title/data attributes, or a
  per-element id) plus every URL the element exposed (`currentSrc` and `<source>` children).
  For `blob:` players the service worker resolves candidates against that element first —
  exact URL, remembered target for that element, media-id tokens, element title, then frame —
  and only falls back to the tab-wide pool when nothing identifies the player. A double-click on
  the on-page button is also ignored while a request is in flight.
- **Overly aggressive URL dedupe no longer merges two different videos.** Selector query
  parameters (`id`, `v`, `videoId`, `mediaId`, `clip`, …) are always kept even when their values
  look like opaque base64/hex hashes.
- **The segment-extension regex is fixed.** `SEGMENT_EXT` had a double-escaped backslash and
  matched *no* URL, so `.ts`/`.m4s` segments leaked into the scan as phantom "videos"; it also
  caused a 404 on one segment to strike through the whole playlist sharing its folder.
  `markUnavailable` now only marks the exact URL, and segment rows are filtered on every entry
  path, including the content script's resource-timing reports.
- **Eliminated multi-second download stalls.**
  - **OPFS appends were O(N²).** Opening a fresh async writable with `keepExistingData: true` per
    chunk made Chromium copy the whole existing file each time (measured 8.7 s of pure store time
    for 50 MB in 256 KB pieces). A dedicated worker (`offscreen/opfs-writer.js`) now holds a
    `FileSystemSyncAccessHandle` and writes in place (~0.16 s for the same 50 MB), with a
    throttled resume journal and the async path kept as fallback.
  - **HLS segment writes are serialised** in the engine (concurrent workers no longer race
    `handle.write`) and **direct downloads batch small stream chunks** (~1 MB) before appending.
  - **Progress writes are throttled.** Rapid non-urgent `JOB_PROGRESS` ticks coalesce to one
    persisted update per 250 ms per job, and `JOB_SEGMENT_DONE` no longer broadcasts a full panel
    repaint for every segment.
  - **Referer/Origin DNR rule is armed before the first byte** instead of only after a 403 rescue.
  - **Offscreen startup race handled** (`sendToOffscreen` retries briefly while the document is
    booting) and `startJob` now uses the retry-aware handoff.
  - **Plain MP4 outputs skip the full-file remux read**, and the capture remux peeks before
    loading the whole recording.
- **Preview/thumbnail fetches no longer hang on a stalled host.** Each panel fetch has a 6 s
  timeout, HLS preview segments are fetched concurrently (up to 4), variant inspection runs up
  to 3 rows in parallel, and the overlay's live-stream probe is bounded to 900 ms.
- **Playlist-vs-segment request race closed.** Playlist URLs seen in `onBeforeRequest` are
  remembered briefly per tab, so a segment that arrives before its playlist's response is not
  promoted to a row.

### Tests
- New unit tests in `tests/core.test.mjs` (now 164 passing): one-click blob target selection on a
  multi-video page, non-blob `<source>` selection, selector-parameter dedupe, 404-on-segment not
  striking through the playlist, and early-segment race suppression.
- Browser acceptance: downloads (42/42), extension reload/resume (8/8), split-audio, capture,
  shelf and anchors pass in real Chromium.

## 3.8.0 — 2026-12-20 — Playable MP4 output; previews arrive together

Two bugs the user hit in real use.

### Fixed
- **Downloads no longer land as raw MPEG-TS or fragmented MP4.** Whatever the
  source container was, the finished file is now a standard, non-fragmented
  `.mp4` that every player opens:
  - **MPEG-TS (HLS `.ts` segments, and `.mp4` URLs that actually serve
    `video/mp2t`)** is remuxed by a new pure-JS demuxer (`core/ts.mjs`):
    H.264 Annex-B is repackaged as AVCC with an `avcC` box (PTS/DTS kept, so
    B-frames stay exact) and AAC ADTS is stripped into raw frames with an
    `esds` header. No re-encode — decoded frames and audio are bit-identical.
  - **Fragmented MP4** (HLS/DASH fMP4 downloads and MediaRecorder captures) is
    rewritten to a plain MP4 with complete sample tables
    (`remuxMp4ToPlain`), so duration and seeking work in every player.
  - A codec the remuxer cannot carry (e.g. HEVC in TS) is left untouched under
    its original extension rather than failing the job.
- **A `.mp4` URL serving `video/mp2t` is classified as a transport stream**
  (`core/classify.mjs`, `guessDirectFormat`), so it is named and converted
  correctly instead of saving TS bytes under `.mp4`.
- **The video list now appears together instead of trickling in.** The preview
  gate still withholds a row until its picture exists, but the thumbnail queue
  grabs **four items at once** instead of one, each grab has a shorter deadline
  (8 s), the row is only gate-timed once its grab actually starts, and a row
  thumbnail for HLS fetches the opening segment instead of the four-scene hover
  montage — faster rows, less data on a metered connection.
- **One-click Record prefers MP4 (H.264 + Opus)** when the browser's
  MediaRecorder supports it, falling back to WebM only when it does not.
- **Overlay one-click Download** deduplicates rotating signed URLs and never
  picks a bare segment (`.ts`/`.m4s`) when its playlist is in the scan.

### Tests
- New `tests/ts.test.mjs` (in `npm test`): TS -> MP4 and fMP4 -> plain MP4
  conversion against the real fixtures, codec-sample preservation, SPS
  dimensions, `video/mp2t` classification.
- `tests/e2e/acceptance.mjs` verifies converted downloads structurally (plain
  MP4, no `moof`) and proves decoded video/audio hashes are identical to the
  source fixtures.

## 3.7.0 — 2026-12-14 — The controls truly stick to the video (and step aside)

### Fixed
- **The buttons no longer lag the picture on a fast scroll.** They used to be a
  `position:fixed` layer whose box was rewritten every animation frame; a fixed
  layer composites apart from the page, so it fell a frame behind while
  scrolling and visibly slid against the video. The overlay host is now
  anchored with `position:absolute` **inside the page content** — a child of the
  video's nearest positioned ancestor — so the browser scrolls the video and the
  buttons together natively. No per-frame maths, no lag, at any scroll speed.

### Changed
- **The cluster only appears when it is wanted.** It now fades out unless the
  video is essentially filling the view (≥85% coverage), so it never floats over
  a half-scrolled-away video. An `IntersectionObserver` trigger plus a cheap
  safety interval drive the check; the geometry write is skipped unless a value
  actually changed.
- Geometry is expressed relative to the anchor and only recomputed on layout
  changes (resize, mutation, fullscreen) — never on scroll.
- The host self-heals onto the video when a re-render tears it out, and re-homes
  into the fullscreen element while fullscreen.
- Tests: `tests/e2e/anchors.mjs` gains a scroll-visibility section, and the
  geometry fixture can now scroll.

## 3.6.0 — 2026-12-12 — Downloads keep their sound; the toggle moves off the player

Two bugs the user hit in real use.

### Fixed
- **Split-audio downloads no longer come out silent.** A very common real-world
  HLS shape — a master whose variant names an `AUDIO` group while its `CODECS`
  string lists *both* an audio and a video codec (which most CDNs do) — was
  resolved as a single-track plan: the audio rendition was never fetched, and the
  finished MP4 had no soundtrack. The variant's `AUDIO` attribute is now the
  authoritative signal, so the separate rendition is downloaded and remuxed as it
  should be. A variant that genuinely carries its own audio in-band is detected
  from the downloaded bytes and left alone, so nothing is ever double-tracked.
- **A fitting bug in the same area:** if the audio rendition could not be
  fetched, the whole download used to fail and nothing was kept. The picture is
  now promoted on its own and the job says exactly what was lost.

### Changed
- **The master (show/hide) button moved to the top of the video.** It used to sit
  in the bottom-right corner beside Download — exactly where the player's own
  fullscreen/settings buttons live, so it covered them. It now sits at the
  video's top-centre, clear of the player's control bar and of both action
  buttons, and it is 32x30 px — small, but still an easy tap target. The two
  action buttons stay welded to the bottom corners.

### Tests
- New `tests/e2e/audio.mjs` (`npm run test:audio`): downloads the CDN-shaped
  split master in a real browser and runs `ffprobe` on the file the browser wrote
  to disk, proving it holds a decodable audio stream — not merely that it
  advertises one.
- `tests/engine.test.mjs`: a CDN-shaped master (both codecs on the variant) must
  still resolve and download its `AUDIO` rendition; a variant that carries audio
  in-band must not be double-tracked.
- `tests/e2e/anchors.mjs`: the master toggle must sit at the video's top, clear
  of the player's controls, and survive a move and a resize.

## 3.5.0 — 2026-12-12 — A source whose preview fails moves to an "unavailable" shelf

The user asked for the list to stay focused on the usable videos, with the rest
kept but set aside — and for that to work in both directions.

### Added
- **An "unavailable" shelf under the main list.** A source whose preview picture
  could not be produced (the grab failed, or the gate waited out its backstop)
  and a source the network proved gone (403/404/expired) are no longer hidden or
  interleaved: they are moved below a dashed divider, dimmed and dashed, and
  folded away by default. The count is shown and one control unfolds them.
- **The move is reversible.** A preview that later succeeds — or an address that
  comes back to life — promotes the row straight back into the live list. A
  parked source is retried a few times, spaced out, so a page that becomes
  reachable again is noticed without a genuinely dead URL being hammered.
- **The shelf opens itself when the main list is empty**, so a page whose only
  finds are still being prepared (or are dead) never looks empty.

### Changed
- **A source still waiting on its first preview is still withheld** from the
  list, exactly as before — it is parked on the shelf only once its preview has
  actually failed, so nothing flickers on and off the shelf.

### Tests
- New `tests/e2e/shelf.mjs` (`npm run test:shelf`): proves the dead source moves
  to the shelf, the working one stays up, the divider appears, the shelf folds
  and unfolds, and a source that becomes reachable is listed in the main list.

## 3.4.2 — 2026-12-12 — The on-page buttons are anchored to the video's corners

A design correction the user asked for: the buttons must *stick to the video*
exactly like the Telegram GIF bridge's button, not float over it.

### Changed
- **Record and Download are now welded to the video's own corners.** Record sits
  at every video's bottom-LEFT, Download at its bottom-RIGHT — the same on every
  video, whatever its size. Each `<video>` gets one invisible, zero-size host
  pinned to the video's rectangle (`position: fixed` over its
  `getBoundingClientRect`), and the two buttons are anchored to that host's
  corners. The cluster therefore moves and scales *with the picture* instead of
  being re-placed by guesswork, so a moving or resizing video can no longer tear
  the buttons out of position. Verified in a real browser (Chrome for Testing):
  the controls hold their corners after the video is moved and resized
  (`npm run test:anchors`).

## 3.4.1 — 2026-12-12 — One video is one row; the preview lives in the row

A debug pass driven by real-browser tests (Chrome for Testing) found that 3.4.0
had broken as much as it fixed. This release corrects it, verified end to end.

### Fixed
- **The Record button errored and never saved.** A capture skips the VERIFYING
  step, but the job state machine only allowed `downloading -> verifying ->
  finalizing`, so `downloading -> finalizing` was refused and the job stuck on
  `downloading` with its bytes on disk and no file. The transition is now legal;
  a capture is verified end to end in a real browser and lands as a saved webm.
- **A capture of a video-only element refused to start.** The chosen MIME always
  named an audio codec (`vp9,opus`), which `MediaRecorder` rejects when the
  captured stream has no audio track. The codecs are now picked from the tracks
  that actually exist, and a recorder error cleans its job up instead of leaving
  it open.
- **One video showed up as two rows: “the video” and “the audio”.** A split-audio
  HLS master lists a video playlist and a demuxed audio rendition, and both
  became rows. The master's children are now suppressed once the master is
  resolved, so the video shows as a single entry. The same is done for the
  YouTube/googlevideo shape, where the video and the audio are two plain files
  sharing one media id: an audio-only file is hidden when a video with the same
  id is present.
- **The one-click Download grabbed a random audio stream.** For a `blob:` player
  the downloader picks the real stream from what the tab fetched; it now never
  picks a bare audio track (an `.m4a`/`.aac`/`.mp3`, an audio-only rendition, or
  an `audio/*` response such as googlevideo's), and it prefers a master playlist
  over a child piece.
- **Rows appeared with an empty thumbnail.** A row whose preview gate opened
  before its thumbnail was painted kept a blank box; the picture is now applied
  the moment it is known.

### Changed
- **The primary preview now plays IN the row's own picture.** Hovering a row no
  longer opens a separate floating window beside it: the row's thumbnail turns
  into the moving video right where the eye is, and leaving the row turns it back
  into the still. The picture is larger (124×74) so the motion is worth watching.
- Clicking the living preview opens the full screening room for a proper watch.

## 3.4.0 — 2026-12-11 — On-page one-click buttons, fast previews, preview-gated rows

The user asked for the video list to show only videos that have a working
preview, for that preview to appear almost instantly instead of downloading the
whole video, and for one-click buttons ON the page itself (like the Telegram GIF
bridge) — a Download and a Record ("Stream") button that work on a YouTube-style
protected player. This release delivers all of it.

### Added
- **On-page one-click controls** (`content/overlay.js`). A small, self-effacing
  cluster of two buttons floats over every video on the page, at its bottom-right
  corner — exactly the shape the user asked for. It lives entirely in a Shadow
  DOM so neither the page nor the panel can style it. One click on the chevron
  fades the whole cluster to a faint chip and the next brings it back; the choice
  is remembered across every site.
- **One-click Download** from the page. It resolves the video's real stream —
  following a `blob:`/MSE player back to the URL `webRequest` already saw — and
  hands the ordinary engine a job, so it behaves exactly like a panel download.
- **One-click Record (the "Stream" button).** This is the fix the user asked for:
  a video whose bytes only ever exist as a decrypted, in-memory MSE stream (a
  YouTube video is the canonical case) has no URL to download, so the honest way
  to keep it is to capture the element that is already playing. The content
  script runs a `MediaRecorder` over `video.captureStream()`, ships the pieces to
  the offscreen document, and the recording lands in the library and the Downloads
  list like any other saved file. It shows a live timer and stops on the second
  click.
- **A capture sink in the offscreen document** (the only place allowed to write
  to disk) reuses the live-recording OPFS path, so a capture is verified, named
  and saved by the same code as everything else.

### Changed
- **A video is listed only once its preview exists.** An item is still detected
  and classified in the background, but its row is withheld until its preview
  picture (a grabbed frame or the page's own poster) is ready — so every row in
  the list has both a still picture and a working hover preview. A backstop timer
  releases a row anyway if no frame can be produced, and reasons that can never be
  framed (dead URL, DRM, audio-only) are never gated, so nothing is hidden forever.
- **Hover previews are fast and show the whole video, not its first seconds.**
  A direct file is previewed from a single small Range request of its HEAD (a few
  MB) instead of being downloaded whole, and an HLS/DASH playlist is stitched from
  a handful of evenly spaced scenes (start, middle, end) rather than only its
  opening — a few small requests that feel instant.
- **The hover window is a small, separate card** a touch larger than the row's
  own picture, and clicking it plays the *whole* video continuously right there
  — no more strip of disconnected frames. The screening-room button still opens
  the full player.
- **Row thumbnails are noticeably larger** (78×52 from 46×46) and a poster is
  shown on the hover tile before it starts playing.

### Fixed
- Stale `thumbQueue`/`thumbCache` plumbing from the old row-observed thumbnail
  grab, replaced by the item-fed prep queue the gate needs.

## 3.3.0 — 2026-12-11 — No torn files, no false rows, no OOM

A full debug pass over the engine, the offscreen downloader and the panel found
four real bugs the unit suite could not see. Three are correctness fixes; the
fourth removes a way the extension could crash itself on a large download.

### Fixed
- **A direct download could resume into a corrupt file, permanently (the worst
  one).** If the browser was killed mid-append, the file kept a half-written
  chunk past the last recorded boundary. The direct downloader then resumed from
  the *raw file length* (garbage included), splicing the rest of the file after
  the torn bytes and misaligning the container — and because the corrupt length
  became the new resume point, every retry resumed from the same broken offset,
  so the job could never recover. It now truncates back to the recorded boundary
  before resuming, exactly as the HLS/DASH path already did.
- **Verification read the whole file into memory.** A multi-GB download (or a
  long live recording) was loaded as one `Uint8Array` in the offscreen document
  at the VERIFYING step — after the bytes were already safe on disk — and the
  renderer could be OOM-killed there. Verification is now streaming: it reads
  small head/tail windows and walks MP4 box headers a few bytes at a time, never
  the payload.
- **A dead code path in the panel.** The `storage.onChanged` handler compared
  the area NAME string against the `chrome.storage.local` *object*, so the whole
  local branch (jobs, settings) never ran live. Now a string compare, matching
  the session branch that was fixed in v3.2.
- **`.m4v` / `.m4a` / `.aac` standalone files never appeared.** They were always
  treated as stream segments, so a whole `.m4v` video or `.m4a` audio file
  fetched via fetch/XHR could never become a row. They are now demoted to
  "segment" only when a playlist actually exists in the same directory.
- **A live/unseekable stream could show a fatal "corrupt file" error.** Pressing
  End/Home on a live stream assigned `currentTime` on a stream with no seekable
  range, which throws; the player turned that into the media-error state. The
  seek is now refused quietly when there is nothing seekable.
- **A dead/expired row did not visually recede.** `color: var(--muted)` named a
  variable that does not exist, so the strike-through row kept full-contrast
  text. Now uses the real token.

### Tests
- A new engine test proves a torn tail is discarded, not spliced in (the memory
  store grew a `tearTail` hook for exactly this). 145 unit tests, all green.

## 3.2.0 — 2026-12-09 — Only list what actually works

Videos are now listed at the moment they become usable — playable, previewable,
downloadable — and never before. This is the bug reported from Twitter/X: a feed
of `<video>` elements fed by MediaSource showed up as a list of rows that could
not be previewed or downloaded, because their real stream had not been fetched
yet.

### Fixed
- **Rows appeared before they were usable (the reported bug).** A `blob:`
  MediaSource player (Twitter's amplify player, and every MSE facade like it) is
  recorded as a placeholder with no address and is **not drawn as a row**. The
  real `.m3u8`/`.mp4` becomes a row the instant the page fetches it, ready to
  preview and download. The placeholder still exists in the scan, so detection is
  never lost while a stream is still hidden.
- **The panel never live-updated from the scan (big one).** `chrome.storage.onChanged`
  passes the area *name* as a string (`"session"`, `"local"`), but the panel
  compared it to the `chrome.storage.session` *object* — always false. The
  service worker deliberately relies on that one channel for scan updates, so
  every detection made while the panel was open was invisible until a reload or
  a manual rescan. This is the "detection / refresh rate is broken" symptom;
  rows now appear within a frame of the stream being fetched.
- **A failed response created a row.** A 403/404 answering an ad or an expired
  link used to have `onResponseStarted` add it as a "video" that could never be
  downloaded. A failure now only *demotes* a URL that was already working (the
  struck-through state) and never creates one.
- **One placeholder per tab broke multi-player pages.** A feed holds several
  players, each with its own still image. Placeholders are now per video,
  identified by the media id the page repeats across its poster and stream URLs.
- **Posters were thrown away with the placeholder.** Twitter states the still on
  the `<video poster>` element, not on the `.m3u8` request. The poster (and
  duration) are now carried from the placeholder onto the real row, in either
  order — stream-then-element or element-then-stream — and matched on the media
  id so each row gets its *own* still, never a neighbour's.
- **The badge count disagreed with the list.** It counted placeholders, so it
  read "3" above an empty list. It now counts exactly the rows the panel draws.

### Added
- An honest empty state: a page with only blob players says «ویدیو هست، نشانی
  هنوز نه» and the status line says how many players were found, instead of
  claiming nothing was detected.

### Tests
- 4 new unit tests for the placeholder lifecycle (created, reused, retired,
  matched by media id, reverse order), and a failed-response test that proves a
  404 never creates a row.
- A new browser acceptance group `(a2)` against a faithful Twitter-shaped feed
  fixture: **12/12** — no row while only placeholders exist, two rows with
  distinct correct posters and enabled Download once the streams are fetched,
  and no placeholder left behind.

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
