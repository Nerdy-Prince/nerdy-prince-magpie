#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Fixture generator for the Magpie acceptance tests.
//
// Produces deterministic media fixtures under tests/fixtures/. Every fixture is
// derived from ONE source clip so byte-for-byte comparisons between what the
// server actually serves and what the extension produces are meaningful.
//
// Fixtures:
//   hls_ts/     MPEG-TS HLS, 2 variants          (default = highest BANDWIDTH)
//   hls_fmp4/   fMP4/CMAF HLS with EXT-X-MAP
//   hls_aes/    AES-128, explicit IV attribute per segment
//   hls_seq/    AES-128, no IV attribute (IV = media sequence number)
//   direct/     plain MP4 with byte-range support
//   drm/        HLS with METHOD=SAMPLE-AES / exotic KEYFORMAT  -> must refuse
//   drm_dash/   DASH MPD with ContentProtection                -> must refuse
//   live/       playlist without EXT-X-ENDLIST                 -> recorded, never refused
//   hls_audio/  video playlist + separate EXT-X-MEDIA audio     -> merged into one MP4
//   hls_split/  two playlists (video-only + audio-only)         -> merged into one MP4
//   dash/       static, unencrypted MPD
//   expected/   the exact bytes a correct downloader must produce
//
// Usage: node tools/make-fixtures.mjs
// ---------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const FX = path.join(ROOT, "tests", "fixtures");
const WORK = path.join(FX, ".work");

const run = (bin, args, opts) =>
  execFileSync(bin, args, { stdio: ["ignore", "pipe", "pipe"], ...(opts || {}) });

const out = (bin, args) =>
  execFileSync(bin, args, { stdio: ["ignore", "pipe", "pipe"] }).toString();

const rmrf = (p) => fs.rmSync(p, { recursive: true, force: true });
const mkdirp = (p) => fs.mkdirSync(p, { recursive: true });
const write = (p, data) => {
  mkdirp(path.dirname(p));
  fs.writeFileSync(p, data);
};
const ls = (dir, re) =>
  fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => (re ? re.test(f) : true)).sort() : [];
const concatFiles = (files) => Buffer.concat(files.map((f) => fs.readFileSync(f)));
const readPlaylist = (p) => fs.readFileSync(p, "utf8");

function totalDuration(text) {
  let t = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = /^#EXTINF:\s*([\d.]+)/.exec(line.trim());
    if (m) t += parseFloat(m[1]);
  }
  return t;
}

// --- 1. source clip --------------------------------------------------------

const SOURCE = path.join(WORK, "clip.mp4");

function makeSource() {
  // 12s / 24fps, GOP-aligned every 2s so segment boundaries are exact.
  run("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=480x270:rate=24:duration=12",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=12",
    "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "baseline",
    "-level", "3.0", "-pix_fmt", "yuv420p",
    "-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
    "-b:v", "400k", "-maxrate", "500k", "-bufsize", "1M",
    "-c:a", "aac", "-b:a", "64k", "-ar", "44100", "-ac", "2",
    "-movflags", "+faststart",
    SOURCE,
  ]);
}

// --- 2. HLS variants -------------------------------------------------------

// Runs ffmpeg's HLS muxer for one variant. Returns the segment filenames.
// NOTE: ffmpeg resolves -hls_fmp4_init_filename / -hls_segment_filename against
// the *cwd*, not the playlist directory. Running with destDir as cwd and using
// purely relative paths keeps the playlist's URIs relative too, which is what
// the extension has to cope with in the wild.
function hlsVariant(destDir, { width, height, bitrate, segType, time = 2 }) {
  rmrf(destDir);
  mkdirp(destDir);
  const isFmp4 = segType === "fmp4";
  run(
    "ffmpeg",
    [
      "-y", "-hide_banner", "-loglevel", "error",
      "-i", SOURCE,
      "-vf", `scale=${width}:${height}`,
      "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "baseline",
      "-level", "3.0", "-pix_fmt", "yuv420p",
      "-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
      "-b:v", bitrate,
      "-c:a", "aac", "-b:a", "64k", "-ac", "2",
      "-f", "hls",
      "-hls_time", String(time),
      "-hls_playlist_type", "vod",
      "-hls_list_size", "0",
      "-hls_flags", "independent_segments",
      "-hls_segment_type", segType,
      "-hls_fmp4_init_filename", "init.mp4",
      "-hls_segment_filename", isFmp4 ? "seg%d.m4s" : "seg%d.ts",
      "index.m3u8",
    ],
    { cwd: destDir }
  );
  const segs = ls(destDir, isFmp4 ? /^seg\d+\.m4s$/ : /^seg\d+\.ts$/);
  if (!segs.length) throw new Error(`no segments produced in ${destDir}`);
  return segs;
}

function buildHlsTs() {
  const dir = path.join(FX, "hls_ts");
  rmrf(dir);

  hlsVariant(path.join(dir, "v0"), { width: 240, height: 136, bitrate: "150k", segType: "mpegts" });
  const v1 = hlsVariant(path.join(dir, "v1"), { width: 480, height: 270, bitrate: "450k", segType: "mpegts" });

  write(
    path.join(dir, "master.m3u8"),
    [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      '#EXT-X-STREAM-INF:BANDWIDTH=180000,AVERAGE-BANDWIDTH=160000,RESOLUTION=240x136,CODECS="avc1.42c00d,mp4a.40.2"',
      "v0/index.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=520000,AVERAGE-BANDWIDTH=470000,RESOLUTION=480x270,CODECS="avc1.42c01e,mp4a.40.2"',
      "v1/index.m3u8",
      "",
    ].join("\n")
  );

  // Highest BANDWIDTH is v1 — the variant a correct default must pick.
  write(path.join(FX, "expected", "hls_ts.ts"), concatFiles(v1.map((s) => path.join(dir, "v1", s))));
  return { dir, segments: v1.length, duration: totalDuration(readPlaylist(path.join(dir, "v1", "index.m3u8"))) };
}

function buildHlsFmp4() {
  const dir = path.join(FX, "hls_fmp4");
  rmrf(dir);

  const segs = hlsVariant(path.join(dir, "v0"), { width: 320, height: 180, bitrate: "300k", segType: "fmp4" });

  write(
    path.join(dir, "master.m3u8"),
    [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      '#EXT-X-STREAM-INF:BANDWIDTH=370000,RESOLUTION=320x180,CODECS="avc1.42c015,mp4a.40.2"',
      "v0/index.m3u8",
      "",
    ].join("\n")
  );

  write(
    path.join(FX, "expected", "hls_fmp4.mp4"),
    Buffer.concat([
      fs.readFileSync(path.join(dir, "v0", "init.mp4")),
      ...segs.map((s) => fs.readFileSync(path.join(dir, "v0", s))),
    ])
  );
  return { dir, segments: segs.length, duration: totalDuration(readPlaylist(path.join(dir, "v0", "index.m3u8"))) };
}

// --- 3. AES-128 ------------------------------------------------------------

const AES_KEY = Buffer.from("0123456789abcdef", "ascii"); // exactly 16 bytes

const encryptCbc = (plain, iv) => {
  const c = crypto.createCipheriv("aes-128-cbc", AES_KEY, iv);
  return Buffer.concat([c.update(plain), c.final()]);
};

// mode "iv-attr"  -> each segment carries its own IV attribute
// mode "sequence" -> no IV attribute; IV is the segment's media sequence number
function buildAes(name, mode) {
  const dir = path.join(FX, name);
  rmrf(dir);

  const srcDir = path.join(FX, "hls_ts", "v1");
  const segs = ls(srcDir, /^seg\d+\.ts$/);
  if (!segs.length) throw new Error("hls_ts/v1 must be built before the AES fixtures");

  const plain = segs.map((s) => fs.readFileSync(path.join(srcDir, s)));
  const extinf = readPlaylist(path.join(srcDir, "index.m3u8"))
    .split(/\r?\n/)
    .filter((l) => l.startsWith("#EXTINF"));

  mkdirp(path.join(dir, "v0"));
  write(path.join(dir, "v0", "key.bin"), AES_KEY);

  const lines = [
    "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-TARGETDURATION:3", "#EXT-X-MEDIA-SEQUENCE:0",
  ];

  segs.forEach((seg, i) => {
    const iv = mode === "iv-attr" ? crypto.createHash("md5").update(`iv-${i}`).digest() : Buffer.alloc(16);
    if (mode === "sequence") iv.writeUInt32BE(i, 12); // 128-bit big-endian sequence number
    // Emit a fresh KEY tag only where the IV actually changes.
    if (i === 0 || mode === "iv-attr") {
      const ivAttr = mode === "iv-attr" ? `,IV=0x${iv.toString("hex")}` : "";
      lines.push(`#EXT-X-KEY:METHOD=AES-128,URI="key.bin"${ivAttr}`);
    }
    lines.push(extinf[i] || "#EXTINF:2.000000,");
    lines.push(seg);
    write(path.join(dir, "v0", seg), encryptCbc(plain[i], iv));
  });
  lines.push("#EXT-X-ENDLIST", "");

  write(path.join(dir, "v0", "index.m3u8"), lines.join("\n"));
  write(
    path.join(dir, "master.m3u8"),
    ["#EXTM3U", "#EXT-X-VERSION:3",
     '#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=480x270,CODECS="avc1.42c01e,mp4a.40.2"',
     "v0/index.m3u8", ""].join("\n")
  );

  // Correct output is the plaintext TS — identical to the hls_ts expectation.
  write(path.join(FX, "expected", `${name}.ts`), Buffer.concat(plain));
  return { dir, segments: segs.length, duration: totalDuration(readPlaylist(path.join(dir, "v0", "index.m3u8"))) };
}

// --- 4. direct MP4 ---------------------------------------------------------

function buildDirect() {
  const dir = path.join(FX, "direct");
  rmrf(dir);
  mkdirp(dir);
  fs.copyFileSync(SOURCE, path.join(dir, "sample.mp4"));
  fs.copyFileSync(SOURCE, path.join(FX, "expected", "direct.mp4"));
  const duration = parseFloat(
    out("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", SOURCE]).trim()
  );
  return { dir, segments: 1, duration };
}

// --- 5. DRM fixtures -------------------------------------------------------

function buildDrm() {
  const dir = path.join(FX, "drm");
  rmrf(dir);
  mkdirp(path.join(dir, "v0"));

  const srcMedia = readPlaylist(path.join(FX, "hls_ts", "v1", "index.m3u8"));
  const extinf = srcMedia.split(/\r?\n/).filter((l) => l.startsWith("#EXTINF"));
  const segs = ls(path.join(FX, "hls_ts", "v1"), /^seg\d+\.ts$/);

  // SAMPLE-AES + a non-identity KEYFORMAT is a real DRM signal. We serve the
  // genuine bytes: this fixture tests refusal, never circumvention.
  const lines = [
    "#EXTM3U", "#EXT-X-VERSION:5", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:3",
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm-key",KEYFORMAT="com.apple.streamingkeydelivery"',
  ];
  segs.forEach((seg, i) => {
    lines.push(extinf[i], seg);
    fs.copyFileSync(path.join(FX, "hls_ts", "v1", seg), path.join(dir, "v0", seg));
  });
  lines.push("#EXT-X-ENDLIST", "");
  write(path.join(dir, "v0", "index.m3u8"), lines.join("\n"));
  write(path.join(dir, "master.m3u8"),
    ["#EXTM3U", "#EXT-X-VERSION:5",
     '#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=480x270,CODECS="avc1.42c01e,mp4a.40.2"',
     "v0/index.m3u8", ""].join("\n"));

  const ddir = path.join(FX, "drm_dash");
  rmrf(ddir);
  mkdirp(ddir);
  write(path.join(ddir, "stream.mpd"), `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
  <Period>
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true">
      <ContentProtection schemeIdUri="urn:uuid:EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED"/>
      <Representation id="v0" bandwidth="500000" codecs="avc1.42c01e" width="480" height="270">
        <BaseURL>v0.mp4</BaseURL>
        <SegmentBase indexRange="0-1000"><Initialization range="0-800"/></SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
`);
  fs.copyFileSync(SOURCE, path.join(ddir, "v0.mp4"));
  return { dir, segments: segs.length, duration: 12 };
}

// --- 6. live playlist ------------------------------------------------------

function buildLive() {
  const dir = path.join(FX, "live");
  rmrf(dir);
  mkdirp(path.join(dir, "v0"));

  const srcMedia = readPlaylist(path.join(FX, "hls_ts", "v1", "index.m3u8"));
  const extinf = srcMedia.split(/\r?\n/).filter((l) => l.startsWith("#EXTINF"));
  const segs = ls(path.join(FX, "hls_ts", "v1"), /^seg\d+\.ts$/);

  // Same media as the VOD playlist, but with no EXT-X-ENDLIST -> live.
  const lines = [
    "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:3",
    "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-DISCONTINUITY-SEQUENCE:0",
  ];
  segs.forEach((seg, i) => {
    lines.push(extinf[i], seg);
    fs.copyFileSync(path.join(FX, "hls_ts", "v1", seg), path.join(dir, "v0", seg));
  });
  write(path.join(dir, "v0", "index.m3u8"), lines.join("\n"));
  write(path.join(dir, "master.m3u8"),
    ["#EXTM3U", "#EXT-X-VERSION:3",
     '#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=480x270,CODECS="avc1.42c01e,mp4a.40.2"',
     "v0/index.m3u8", ""].join("\n"));
  return { dir, segments: segs.length, duration: totalDuration(readPlaylist(path.join(dir, "v0", "index.m3u8"))) };
}

// --- 7. static DASH --------------------------------------------------------

function buildDash() {
  const dir = path.join(FX, "dash");
  rmrf(dir);
  mkdirp(dir);
  run("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", SOURCE,
    "-map", "0:v:0", "-map", "0:a:0",
    "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "baseline",
    "-pix_fmt", "yuv420p", "-g", "48", "-keyint_min", "48", "-sc_threshold", "0", "-b:v", "400k",
    "-c:a", "aac", "-b:a", "64k",
    "-f", "dash", "-seg_duration", "2", "-use_template", "1", "-use_timeline", "0",
    "-init_seg_name", "init-$RepresentationID$.m4s",
    "-media_seg_name", "chunk-$RepresentationID$-$Number%05d$.m4s",
    "stream.mpd",
  ], { cwd: dir });
  return { dir, segments: ls(dir, /chunk-.*\.m4s$/).length, duration: 12 };
}

/**
 * HLS with the audio in its own rendition group — the shape most real sites use
 * above 480p, and the one that needs a remux to become a single playable file.
 *
 * Built from the DASH fixtures' already-split fMP4 tracks (init-0/chunk-0 is
 * video-only, init-1/chunk-1 is audio-only), so nothing new has to be encoded.
 * The two tracks are deliberately different lengths — 6 video chunks against 7
 * audio chunks — because a merge that assumes equal counts is a real bug.
 */
function buildHlsSplit() {
  const dir = path.join(FX, "hls_split");
  rmrf(dir);
  mkdirp(dir);

  const dash = path.join(FX, "dash");
  const vid = ls(dash, /^chunk-0-.*\.m4s$/).sort();
  const aud = ls(dash, /^chunk-1-.*\.m4s$/).sort();
  if (!vid.length || !aud.length) throw new Error("hls_split needs the dash fixtures; run the dash step first");

  const media = (init, chunks) =>
    [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      "#EXT-X-TARGETDURATION:2",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      `#EXT-X-MAP:URI="../dash/${init}"`,
      ...chunks.flatMap((c) => ["#EXTINF:2.000000,", `../dash/${c}`]),
      "#EXT-X-ENDLIST",
      "",
    ].join("\n");

  write(path.join(dir, "video.m3u8"), media("init-0.m4s", vid));
  write(path.join(dir, "audio.m3u8"), media("init-1.m4s", aud));
  write(
    path.join(dir, "master.m3u8"),
    [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=480x270,CODECS="avc1.42c01e",AUDIO="aud"',
      "video.m3u8",
      "",
    ].join("\n")
  );

  // The CDN-shaped master: identical to the one above EXCEPT the variant's
  // CODECS lists BOTH codecs (as most real CDNs do) while the audio still lives
  // in the separate rendition. This is the exact shape that used to be skipped —
  // the codec-only rule saw "audio is present" and never fetched the rendition,
  // producing a silent MP4 — so it is asserted on directly.
  write(
    path.join(dir, "master-cdn.m3u8"),
    [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=480x270,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud"',
      "video.m3u8",
      "",
    ].join("\n")
  );

  return { dir, video: vid.length, audio: aud.length };
}

/**
 * Audio-only HLS: a master whose single variant carries no video at all.
 * This is what a podcast or a music page serves, and it must be detected as
 * audio and saved as `.m4a` rather than as a broken silent video.
 */
function buildHlsAudio() {
  const dir = path.join(FX, "hls_audio");
  rmrf(dir);
  mkdirp(dir);

  const dash = path.join(FX, "dash");
  const aud = ls(dash, /^chunk-1-.*\.m4s$/).sort();
  if (!aud.length) throw new Error("hls_audio needs the dash fixtures; run the dash step first");

  write(
    path.join(dir, "audio.m3u8"),
    [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      "#EXT-X-TARGETDURATION:2",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      '#EXT-X-MAP:URI="../dash/init-1.m4s"',
      ...aud.flatMap((c) => ["#EXTINF:2.000000,", `../dash/${c}`]),
      "#EXT-X-ENDLIST",
      "",
    ].join("\n")
  );
  write(
    path.join(dir, "master.m3u8"),
    [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      '#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"',
      "audio.m3u8",
      "",
    ].join("\n")
  );

  return { dir, audio: aud.length };
}

// --- main ------------------------------------------------------------------

function main() {
  mkdirp(WORK);
  mkdirp(path.join(FX, "expected"));

  const report = {};
  const steps = [
    ["source", () => { makeSource(); return { duration: 12 }; }],
    ["hls_ts", buildHlsTs],
    ["hls_fmp4", buildHlsFmp4],
    ["hls_aes", () => buildAes("hls_aes", "iv-attr")],
    ["hls_seq", () => buildAes("hls_seq", "sequence")],
    ["direct", buildDirect],
    ["drm", buildDrm],
    ["live", buildLive],
    ["dash", buildDash],
    ["hls_split", buildHlsSplit],
    ["hls_audio", buildHlsAudio],
  ];

  for (const [name, fn] of steps) {
    const t0 = Date.now();
    report[name] = fn();
    console.error(`  built ${name.padEnd(10)} ${Date.now() - t0}ms`);
  }

  write(path.join(FX, "manifest.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}

main();
