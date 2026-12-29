# <img src=".github/np/logo.svg" width="44" height="44" align="absmiddle" alt=""> Magpie

Magpie finds videos and audio streams on the page you’re viewing — including YouTube — previews a stream in the side panel before you download it, and records a live HLS broadcast.

![Magpie — Video downloads & live recording](.github/np/banner.png)

<p align="center">
  <a href="https://github.com/Nerdy-Prince/nerdy-prince-magpie/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/Nerdy-Prince/nerdy-prince-magpie?style=flat-square&color=b78bff"></a>
  <a href="https://github.com/Nerdy-Prince/nerdy-prince-magpie/network/members"><img alt="Forks" src="https://img.shields.io/github/forks/Nerdy-Prince/nerdy-prince-magpie?style=flat-square&color=6ee7f0"></a>
  <a href="https://github.com/Nerdy-Prince/nerdy-prince-magpie/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/Nerdy-Prince/nerdy-prince-magpie?style=flat-square&color=ffd98a"></a>
  <img alt="Manifest" src="https://img.shields.io/badge/Manifest-V3-b78bff?style=flat-square">
  <img alt="Chrome" src="https://img.shields.io/badge/Chrome-116%2B-5fe0a0?style=flat-square">
  <a href="https://github.com/Nerdy-Prince"><img alt="Author" src="https://img.shields.io/badge/by-Nerdy%20Prince-ff8fd0?style=flat-square"></a>
  <a href="https://x.com/Nerdy_Prince1"><img alt="X" src="https://img.shields.io/badge/X-%40Nerdy__Prince1-000000?style=flat-square&logo=x&logoColor=white"></a>
</p>

**Made by [Nerdy Prince](https://github.com/Nerdy-Prince)** · **X: [@Nerdy_Prince1](https://x.com/Nerdy_Prince1)** · **Repo: [nerdy-prince-magpie](https://github.com/Nerdy-Prince/nerdy-prince-magpie)**

Like the bird it is named after, **Magpie** collects the shiny things — every video and audio
stream on a page — and brings them home **verified**. It is a Manifest V3 Chrome side-panel
extension with a live preview, resumable downloads, live HLS recording, and a pure-Rust-free,
honest output path: nothing is re-encoded, everything is checked before it is saved.

> **3.9.0** adds native **YouTube download**: watch pages become one `YT` row with H.264/AAC quality choices (up to 1080p), lossless track merging, and one-click support. See **What it does** below.
> v1.x was an MSE/popup recorder, fully replaced by the 2.0 rewrite. **3.8.x** turns
> every download into a standard playable `.mp4` (MPEG-TS and fragmented MP4 are remuxed
> without re-encoding), eliminates multi-second download stalls with an OPFS sync writer,
> and makes the on-page one-click button pick the exact player you clicked.
> **3.4.x** adds on-page one-click **Download** and **Record** buttons (the latter captures a
> protected MSE player such as YouTube's, which has no fetchable URL), lists a
> video only once its preview exists, and makes hover previews play *in* the row.
> **3.2.0** lists a video only once it is actually usable, and **3.1.0** renamed the
> project to Magpie and rebuilt the interface (see [What changed in 3.0](#what-changed-in-30)).

### 🎬 Demo

<p align="center">
  <a href="https://github.com/Nerdy-Prince/nerdy-prince-magpie/releases/download/v3.8.4/magpie-demo.mp4">
    <img src="docs/panel-thumbs.png" alt="Magpie demo — click to play the video" width="280">
  </a>
</p>

▶️ [Watch the demo video](https://github.com/Nerdy-Prince/nerdy-prince-magpie/releases/download/v3.8.4/magpie-demo.mp4) — captures a stream and saves a verified `.mp4`.

<p align="center">
  <a href="docs/panel.png"><img src="docs/panel.png" alt="Magpie side panel — dark theme" width="42%"></a>
  <a href="docs/panel-light.png"><img src="docs/panel-light.png" alt="Magpie side panel — light theme" width="42%"></a>
</p>

<p align="center">
  <a href="docs/preview.png"><img src="docs/preview.png" alt="Magpie screening room preview" width="42%"></a>
  <a href="docs/settings.png"><img src="docs/settings.png" alt="Magpie settings" width="42%"></a>
</p>

*Screenshots: dark/light side panel, screening room and settings — click to open full size.*

---


## English

### What it does

- **Finds** direct files (`mp4 m4v webm mkv mov ts m4s ogv flv 3gp mp3 m4a aac ogg oga opus wav flac`),
  **HLS** (`m3u8`, incl. AES-128) and **static DASH** (`mpd`) — from the DOM, `<source>`s,
  open shadow roots, iframes, `performance` entries, JSON-LD, `og:`/`twitter:` meta and observed
  network responses.
- **Downloads for real and verifies:** byte-count checks for direct files, TS framing
  (size % 188, `0x47` sync), MP4 `moov`/`mdat`/`moof` structure, per-segment HTTP status. A file
  is handed to `chrome.downloads` only after it passes.
- **Streams to disk:** every segment goes straight to OPFS; a whole video never sits in RAM.
- **Records live HLS** by media-sequence, so the sliding window cannot corrupt the result.
- **Resumes** from the last completed segment after the panel, the tab or the whole browser
  closed — the file itself is the authority on what is already written.
- **Previews**: the row's own thumbnail turns into a muted living video on hover (and
  back into the still when the pointer leaves), plus a full screening room with transport,
  timecode, segment rail, speed, PiP and fullscreen. A **Nerdy Prince** watermark rides the
  preview. Hover previews are stitched from a few evenly spaced scenes (start, middle, end),
  so they are fast and show the whole video. A video is listed only once its preview picture
  exists; if a preview never arrives (or the address turns out to be dead), the source is moved
  to an **"unavailable" shelf** below the list — dimmed and folded away — and back up again the
  moment it becomes usable.
- **On-page one-click buttons:** a small, self-effacing Download and Record cluster is anchored
  to every video's own corners — Record at the bottom-left, Download at the bottom-right — so it
  rides the picture exactly like the Telegram GIF bridge's button (Shadow-DOM isolated). A tiny
  master toggle at the video's **top-centre** — deliberately off the player's own control bar —
  fades the two buttons away on one click and brings them back on the next.
  **Record** captures the element that is playing, so a protected `blob:`/MSE player — a YouTube
  video is the canonical case — can still be saved.
- **Split audio is joined, not dropped:** a stream whose soundtrack lives in its own HLS rendition
  or DASH adaptation set is downloaded on both tracks and **remuxed into one file with sound**
  (coded samples copied verbatim — no re-encode). This holds for the common CDN shape whose variant
  lists both codecs while still demuxing the audio.
- **Local/VPN-safe discovery:** local or loopback non-media services (including VPN/proxy control
  APIs) are never promoted into the media list; genuine local media on any port still works, and an
  exact local endpoint can be allowlisted in Settings. Magpie never scans local ports or changes
  global proxy configuration.
  - **YouTube support (3.9.0):** dedicated YouTube detection turns a watch page into one `YT` row with quality choices (1080p–144p, H.264) and an AAC audio track. Video and audio are downloaded with verified byte ranges, remuxed losslessly into one MP4, and verified again. Works from the panel selector and the one-click overlay; no login, cookie, proxy or DRM bypass is used.

### Install (unpacked)

1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → pick this folder.
3. Click the toolbar icon to open the **side panel** (Chrome 116+).

Everything is bundled locally: `lib/hls.min.js`, the Vazirmatn and Inter fonts (OFL),
`lib/watermark.js`. No remote code, no `eval` (MV3 requirement) — enforced by `npm run lint`.

### Architecture

| Part | File | Role |
|---|---|---|
| Service worker | `background.js` | Orchestration, persistence, `chrome.downloads`, DNR Referer rules |
| Detection | `content/detect.js` | Elements, shadow DOM, iframes, resource timing, JSON-LD, DRM signals |
| Classification | `core/classify.mjs` | **Single source of truth** for extensions/Content-Type/kind |
| Engine | `core/*.mjs` | Playlist/MPD parsing, AES-128, pure-JS muxer, verification, job state machine, retry |
| Download | `offscreen/*.mjs` | **The only** place network downloads happen; immediate OPFS writes |
| UI | `ui/panel.*`, `ui/player.*` | The side panel and the screening room |
| Theme | `ui/tokens.css` | Colour/space/shape/motion tokens, light and dark |

### 📸 Panel preview

| Dark | Light |
|:--:|:--:|
| ![Magpie panel](docs/panel.png) | ![Magpie panel, light](docs/panel-light.png) |

**Design language — “Aviary”.** A cinematic collect-light interface: deep space with one
iridescent feather accent, glassy elevated cards and a live spectral rail that reads like a
signal scope. All colour, shape and motion come from `ui/tokens.css`; the panel and the player
use disjoint class namespaces (`.item/.job` vs `.npp-`).

### What changed in 3.0

Correctness fixes, each locked by a test:
- **Download completion can no longer be lost.** The download→job handoff lived in an
  in-memory map, so a service-worker eviction during a download stranded the job on
  `finalizing`. It is now persisted in `storage.session` and reconciled on every wake.
- **DNR rule ids no longer collide across a restart.** The counter is seeded past any existing
  session rule, so a resumed job actually gets its Referer and stops 403-ing.
- **Split-audio resume is correct.** Video and audio segment indices are namespaced separately
  end to end; an audio index can no longer overwrite the video index.
- **A stalled response body now times out.** The timeout covered headers only; a server that
  sent headers and then stalled could hang a download forever.
- **An injected `fetch` is actually used** (it was silently dropped), so the tests stop hitting
  the real network.
- **A failed segment stops the pool immediately** instead of fetching the rest of the queue.
- **The OPFS sidecar is debounced**, so a long recording no longer rewrites megabytes of JSON
  per second (O(n²) → amortised).
- **Detection hardening:** shadow roots are now observed for late media; DRM poll timers stop
  when their element leaves the DOM; the reported/timing sets are bounded; the unhandled
  rejection from `sendMessage` is caught.
- **Manifest tightened:** the over-broad `web_accessible_resources` is gone, the redundant
  `activeTab` is removed, icons and CSP are correct.
- **Accessibility:** the preview is a real `role="dialog"` with focus return, job rails are
  `role="progressbar"`, non-previewable peeks are removed from the tab order, and the scan
  summary is a live region.
- **Performance:** row interaction is delegated once to the list instead of six listeners per
  row, so a page with hundreds of sources no longer builds thousands of closures.
- **CI + lint + tests:** a GitHub Actions workflow, a cross-file linter (syntax, extension-list
  drift, manifest, MV3), and 137 unit tests (was 110) including the real OPFS store, DNR
  restart-safety and the manifest itself.

### Tests

```bash
npm run fixtures      # rebuild the fixtures (needs ffmpeg)
npm run lint          # syntax, extension drift, manifest, MV3
npm test              # unit tests
npm run test:e2e      # loads the extension in Chrome for Testing
npm run test:audio    # real download + ffprobe: the output file has sound
npm run test:capture  # on-page recorder handshake, ordering and failure paths
npm run test:split    # split-audio HLS collapse check
npm run test:anchors  # overlay anchoring and scroll visibility
npm run test:shelf    # unavailable shelf folding/promotion
npm run test:local-policy # local/VPN endpoint safety
npm run test:all      # lint + unit + every browser e2e suite
```

### Legal note

Magpie only detects and downloads accessible video resources. Respecting copyright and each
site's rules is the user's responsibility.

---

## فارسی

**ساختهٔ [Nerdy Prince](https://github.com/Nerdy-Prince)** · **X: [@Nerdy_Prince1](https://x.com/Nerdy_Prince1)** · **مخزن: [nerdy-prince-magpie](https://github.com/Nerdy-Prince/nerdy-prince-magpie)**

مثل پرنده‌ای که نامش را از آن گرفته، **Magpie** هر چیز براق صفحه را جمع می‌کند — هر ویدیو و
صدای قابل‌دسترسی (از جمله یوتیوب) — و **تأییدشده** به خانه می‌آورد. یک اکستنشن پنل‌کناری Chrome با Manifest V3،
پیش‌نمایش زنده، دانلود قابل‌ادامه، ضبط زندهٔ HLS، و خروجی صادقانه: هیچ چیزی دوباره انکود نمی‌شود و
همه‌چیز پیش از ذخیره بررسی می‌شود.

> نسخهٔ ۱.x یک ضبط‌کنندهٔ MSE/popup بود که در بازنویسی ۲.۰ کامل جایگزین شد. در نسخهٔ
> **۳.۰.۰** پروژه به Magpie تغییر نام داد، رابط‌کاربری از نو ساخته شد و مجموعه‌ای از باگ‌های
> واقعی درستی برطرف شد.

### 🎬 نمایش

<p align="center">
  <a href="docs/panel.png"><img src="docs/panel.png" alt="پنل Magpie — تم تیره" width="42%"></a>
  <a href="docs/panel-light.png"><img src="docs/panel-light.png" alt="پنل Magpie — تم روشن" width="42%"></a>
</p>

<p align="center">
  <a href="docs/preview.png"><img src="docs/preview.png" alt="اتاق نمایش Magpie" width="42%"></a>
  <a href="docs/settings.png"><img src="docs/settings.png" alt="تنظیمات Magpie" width="42%"></a>
</p>

*تصاویر: پنل تیره/روشن، اتاق نمایش و تنظیمات — برای اندازهٔ کامل کلیک کنید.*

### چه می‌کند

- **پیدا می‌کند:** فایل‌های مستقیم، **HLS** (شامل AES-128) و **DASH ایستا** — از DOM،
  `<source>`ها، shadow rootهای باز، iframeها، ورودی‌های `performance`، JSON-LD، متاهای
  `og:`/`twitter:` و پاسخ‌های شبکه‌ای که دیده است.
- **واقعی دانلود و تأیید می‌کند:** بررسی بایت‌ها برای فایل مستقیم، ساختار TS (`% ۱۸۸` و
  سینک `0x47`)، وجود `moov`/`mdat`/`moof` در MP4 و وضعیت HTTP هر قطعه.
- **به دیسک جریان می‌دهد:** هر قطعه بی‌درنگ در OPFS نوشته می‌شود؛ هیچ ویدیویی کامل در RAM
  نمی‌ماند.
- **ضبط زندهٔ HLS** بر پایهٔ شمارهٔ ترتیب رسانه، پس پنجرهٔ لغزان نتیجه را خراب نمی‌کند.
- **ادامه می‌دهد** از آخرین قطعهٔ کامل‌شده، حتی بعد از بستن پنل، تب یا مرورگر — خودِ فایل
  ملاک است که چه چیزی نوشته شده.
- **پیش‌نمایش:** کاشی بی‌صدا روی هاور و یک اتاق نمایش کامل با ترابری، تایم‌کد، نوار قطعه،
  سرعت، PiP و تمام‌صفحه. واترمارک **Nerdy Prince** روی پیش‌نمایش می‌آید.
- **دکمه‌های یک‌کلیکی روی صفحه:** یک خوشهٔ کوچک و مینیمال دانلود و ضبط در گوشهٔ
  پایین-چپ (ضبط) و پایین-راست (دانلود) هر ویدیو (جداشده در Shadow DOM) که دقیقاً به خودِ
  تصویر می‌چسبد. یک دکمهٔ کوچکِ محو/نمایش در **بالای ویدیو** (دور از نوار کنترل پخش‌کننده)
  هر دو دکمه را با یک کلیک محو و دوباره ظاهر می‌کند. دکمهٔ **ضبط** خودِ عنصر در حال پخش را
  ضبط می‌کند، پس از پس پخش‌کنندهٔ محافظت‌شده (MSE/`blob:`، مثل یوتیوب) هم برمی‌آید.
- **پشتیبانی یوتیوب (نسخهٔ ۳.۹.۰):** تشخیص اختصاصی یوتیوب هر صفحهٔ تماشا را به یک ردیف `YT` با انتخاب کیفیت (۱۰۸۰p تا ۱۴۴p، H.264) و مسیر صدای AAC تبدیل می‌کند. تصویر و صدا با بازه‌های بایتی تأییدشده دانلود و بدون انکود مجدد در یک MP4 سالم ادغام می‌شوند. هم از انتخاب کیفیت پنل و هم با دکمهٔ دانلود یک‌کلیکی روی ویدیو کار می‌کند؛ از ورود، کوکی، پروکسی یا دور زدن DRM استفاده نمی‌شود.
- **صدای جداگانه ادغام می‌شود، نه دور ریخته:** اگر صدای یک استریم در رندیشن جداگانهٔ HLS یا
  مجموعهٔ DASH باشد، هر دو مسیر دانلود و در یک فایل **با صدا** ریمکس می‌شوند (بایت‌های کدشده
  دست‌نخورده — بدون انکود مجدد). این برای شکل رایج CDN هم که روی variant هر دو کدک را
  می‌نویسد ولی صدا را جدا نگه می‌دارد برقرار است.

### نصب (Unpacked)

۱. `chrome://extensions` → **Developer mode** را روشن کن.
۲. **Load unpacked** → این پوشه را انتخاب کن.
۳. روی آیکون نوارابزار بزن تا **پنل کناری** باز شود (Chrome 116+).

همه‌چیز داخل بسته است: `lib/hls.min.js`، فونت‌های Vazirmatn و Inter (OFL)، `lib/watermark.js`.
هیچ کد راه‌دور و هیچ `eval` نیست — و `npm run lint` همین را تضمین می‌کند.

### معماری

| بخش | فایل | نقش |
|---|---|---|
| سرویس‌ورکر | `background.js` | هماهنگی، ذخیرهٔ وضعیت، `chrome.downloads`، قواعد Referer با DNR |
| شناسایی | `content/detect.js` | عناصر، shadow DOM، iframe، resource timing، JSON-LD، سیگنال DRM، صفحهٔ یوتیوب |
| طبقه‌بندی | `core/classify.mjs` | **تنها منبع حقیقت** برای پسوند/Content-Type/نوع |
| موتور | `core/*.mjs` | تجزیهٔ پلی‌لیست/MPD، AES-128، muxer خالص JS، تأیید، ماشین وضعیت، retry، یوتیوب (`youtube.mjs` / `youtube-job.mjs`) |
| دانلود | `offscreen/*.mjs` | **تنها** جایی که دانلود شبکه انجام می‌شود؛ نوشتن بی‌درنگ در OPFS |
| رابط | `ui/panel.*`, `ui/player.*` | پنل کناری و اتاق نمایش |
| تم | `ui/tokens.css` | توکن‌های رنگ/فاصله/شکل/حرکت، تم روشن و تاریک |

### 📸 نمایی از پنل

| تیره | روشن |
|:--:|:--:|
| ![پنل Magpie](docs/panel.png) | ![پنل Magpie، روشن](docs/panel-light.png) |

**زبان طراحی — «Aviary».** یک رابط سینمایی جمع‌کردنِ نور: فضای عمیق با یک لهجهٔ پُر‌رنگ پرمانند،
کارت‌های شیشه‌ای و یک نوار طیفی زنده که مثل اسکوپ سیگنال خوانده می‌شود. همهٔ رنگ‌ها و شکل‌ها از
`ui/tokens.css` می‌آیند و نام‌کلاس‌های پنل و پخش‌کننده هیچ هم‌پوشانی ندارند.

### در نسخهٔ ۳.۰ چه عوض شد

- **تکمیل دانلود دیگر گم نمی‌شود.** نگاشت دانلود↔کار در حافظه بود؛ با بیرون‌رفتن سرویس‌ورکر
  کار روی `finalizing` گیر می‌کرد. الان در `storage.session` ذخیره و در هر بیداری تطبیق می‌شود.
- **شناسه‌های قاعدهٔ DNR دیگر پس از ری‌استارت تداخل نمی‌کنند.** شمارنده از بالای قواعد موجود
  شروع می‌شود، پس کارِ ادامه‌یافته واقعاً Referer می‌گیرد.
- **ادامهٔ صدای جدا درست شد.** شاخص‌های قطعهٔ ویدیو و صدا در کل مسیر تفکیک شده‌اند.
- **بدنهٔ راکد پاسخ حالا تایم‌اوت می‌شود.** تایم‌اوت فقط هدرها را می‌گرفت.
- **`fetch` تزریق‌شده واقعاً استفاده می‌شود** (پیش‌تر بی‌صدا نادیده گرفته می‌شد).
- **قطعهٔ خطادار فوراً استخر را متوقف می‌کند**، نه اینکه بقیهٔ صف را بگیرد.
- **sidecar در OPFS دیبانس شد**، پس ضبط طولانی دیگر مگابایت‌ها JSON را هر ثانیه بازنویسی نکند.
- **سخت‌سازی شناسایی:** shadow rootها برای رسانهٔ دیرهنگام دیده می‌شوند؛ تایمرهای DRM با حذف
  عنصر متوقف می‌شوند؛ مجموعه‌ها کراندار شدند؛ rejection بی‌مراقب `sendMessage` گرفته می‌شود.
- **مانیفست جمع‌وجور شد:** `web_accessible_resources` اضافی حذف و `activeTab` تکراری برداشته شد.
- **دسترس‌پذیری:** پیش‌نمایش یک `role="dialog"` واقعی با بازگشت فوکوس، نوار کار
  `role="progressbar"`، حذف peekهای غیرقابل‌پیش‌نمایش از ترتیب تب، و اعلام اسکن با live region.
- **کارایی:** تعامل ردیف یک‌بار به فهرست delegate شد، نه شش listener برای هر ردیف.
- **CI + lint + تست:** ورک‌فلوی GitHub Actions، لینتر بین‌فایلی و ۱۳۷ تست واحد (قبلاً ۱۱۰).

### تست

```bash
npm run fixtures      # ساخت دوبارهٔ fixtureها (نیاز به ffmpeg)
npm run lint          # سینتکس، drift پسوندها، مانیفست، MV3
npm test              # تست‌های واحد
npm run test:e2e      # بارگذاری اکستنشن در Chrome for Testing
npm run test:audio    # دانلود واقعی + ffprobe: فایل خروجی صدا دارد
npm run test:capture  # ضبط صفحه، ترتیب قطعه‌ها و مسیرهای خطا
npm run test:split    # بررسی ادغام صدای جدا
npm run test:anchors  # چسبیدن overlay و نمایش هنگام اسکرول
npm run test:shelf    # پنهان/بازیابی منابع ناموجود
npm run test:local-policy # سیاست امنیتی endpointهای محلی/VPN
npm run test:all      # lint + تست واحد + همهٔ e2eهای مرورگر
```

### نکتهٔ حقوقی

Magpie فقط منابع ویدیویی قابل‌دسترسی را شناسایی و دانلود می‌کند. مسئولیت رعایت حق کپی‌رایت و
قوانین هر سایت با کاربر است.

---

<!-- np-star -->
## ⭐ Like this project?

If this project was useful to you, please consider leaving a **⭐ star** on GitHub.
It costs you nothing, but it helps the project get discovered by others who need it —
and it's a big motivation for me to keep improving it.

- ⭐ **Star on GitHub:** [https://github.com/Nerdy-Prince/nerdy-prince-magpie](https://github.com/Nerdy-Prince/nerdy-prince-magpie)
- 🐦 **Follow on X:** [@Nerdy_Prince1](https://x.com/Nerdy_Prince1)
- 💻 **More of my projects:** [github.com/Nerdy-Prince](https://github.com/Nerdy-Prince)
