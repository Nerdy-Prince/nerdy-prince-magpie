// Dedicated YouTube detection and stream selection. Pure: no chrome.*, no DOM.
// The watch page normally embeds only format metadata. Use the public player
// response when direct URLs are present; never decrypt ciphers or use cookies.
// Only direct H.264/AAC MP4 tracks are eligible. Capture is not disguised.

export const YT_WATCH = /^https?:\/\/(?:(?:www|m|music)\.)?youtube\.com\/(?:watch\b|shorts\/|live\/|embed\/)|^https?:\/\/youtu\.be\//i;

export function youtubeId(raw) {
  try {
    const u = new URL(String(raw));
    if (u.hostname === 'youtu.be' || u.hostname === 'www.youtu.be') {
      const id = u.pathname.split('/')[1] || '';
      return /^[\w-]{11}$/.test(id) ? id : '';
    }
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return '';
    if (u.pathname === '/watch') {
      const id = u.searchParams.get('v') || '';
      return /^[\w-]{11}$/.test(id) ? id : '';
    }
    const m = /^\/(?:shorts|embed|live)\/([\w-]{11})(?:[/?#]|$)/.exec(u.pathname);
    return m ? m[1] : '';
  } catch { return ''; }
}

export function youtubeIdFromHtml(html) {
  const s = String(html || '');
  const m = /"videoId"\s*:\s*"([\w-]{11})"/.exec(s);
  if (m) return m[1];
  const a = /"id"\s*:\s*"([\w-]{11})"/.exec(s);
  return a ? a[1] : '';
}

export function extractPlayerResponse(html) {
  const s = String(html || '');
  const start = s.search(/ytInitialPlayerResponse\s*=\s*\{/);
  if (start < 0) return null;
  const from = s.indexOf('{', start);
  let depth = 0, quoted = false, escape = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(s.slice(from, i + 1)); } catch { return null; }
    }
  }
  return null;
}

// Public watch page supplies an anonymous visitorData token used only as context.
export function visitorDataFromHtml(html) {
  return /"visitorData"\s*:\s*"([^"]+)"/.exec(String(html || ''))?.[1] || '';
}

export function youtubePlayerRequest(id, visitorData = '') {
  return {
    videoId: id,
    context: { client: {
      clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471',
      hl: 'en', ...(visitorData ? { visitorData } : {}),
    } },
    contentCheckOk: true, racyCheckOk: true,
  };
}

export function youtubeTitle(meta) {
  return String(meta?.videoDetails?.title || 'YouTube').trim().slice(0, 120) || 'YouTube';
}

function heightOf(f) { return Number(f.height) || 0; }
function isAudio(f) { return /^audio\//i.test(f.mimeType || '') && /mp4a/i.test(f.mimeType || ''); }
function isVideo(f) { return /^video\/mp4/i.test(f.mimeType || '') && /avc1/i.test(f.mimeType || ''); }
function playable(f) {
  if (!f || typeof f.url !== 'string' || f.type === 'FORMAT_STREAM_TYPE_OTF' || f.drm || f.has_drm) return false;
  try { const u = new URL(f.url); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
}

/** Summarise the response without persisting signed URLs. */
export function youtubeSummary(meta) {
  const status = meta?.playabilityStatus?.status || '';
  if (status !== 'OK') {
    return { ok: false, status, error: String(meta?.playabilityStatus?.reason || `YouTube status: ${status || 'unknown'}`) };
  }
  const all = [...(meta?.streamingData?.adaptiveFormats || []), ...(meta?.streamingData?.formats || [])];
  const seen = new Set();
  const rows = [];
  for (const f of all) {
    if (!playable(f) || (!isVideo(f) && !isAudio(f))) continue;
    const drc = !!f.isDrc || /(?:^|&|_)drc(?:&|_|=|$)/.test(String(f.xtags || ''));
    const key = `${f.itag}|${f.mimeType}|${heightOf(f)}|${drc ? 'drc' : 'clean'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      itag: f.itag, kind: isVideo(f) ? 'video' : 'audio',
      height: heightOf(f), width: Number(f.width) || 0, fps: Number(f.fps) || 0,
      bitrate: Number(f.bitrate) || 0, size: Number(f.contentLength) || 0,
      drc: !!f.isDrc || /(?:^|&|_)drc(?:&|_|=|$)/.test(String(f.xtags || '')), mime: f.mimeType || '', codecs: /codecs="([^"]+)"/.exec(f.mimeType || '')?.[1] || '',
    });
  }
  const video = rows.filter(f => f.kind === 'video').sort((a, b) => heightOf(b) - heightOf(a) || b.fps - a.fps || b.bitrate - a.bitrate);
  const audio = rows.filter(f => f.kind === 'audio').sort((a, b) => Number(!!a.drc) - Number(!!b.drc) || b.bitrate - a.bitrate);
  if (!video.length || !audio.length) {
    return { ok: false, status: 'UNSUPPORTED', error: !video.length ? 'ویدیوی مستقیم سازگار (H.264) برای این لینک پیدا نشد.' : 'صدای مستقیم سازگار (AAC) برای این لینک پیدا نشد.' };
  }
  return { ok: true, id: String(meta?.videoDetails?.videoId || ''), title: youtubeTitle(meta),
    duration: Number(meta?.videoDetails?.lengthSeconds) || 0, video, audio,
    combinations: video.map(v => ({ video: v.itag, audio: audio[0]?.itag ?? null })) };
}

/** Keep full signed URLs only in memory for the job start. */
export function youtubeChoices(meta) {
  const all = [...(meta?.streamingData?.adaptiveFormats || []), ...(meta?.streamingData?.formats || [])];
  const out = [];
  for (const f of all) {
    if (!playable(f) || (!isVideo(f) && !isAudio(f))) continue;
    out.push({ ...f, kind: isVideo(f) ? 'video' : 'audio' });
  }
  return out;
}

export function pickYoutubeTracks(meta, selected = null) {
  const choices = youtubeChoices(meta);
  const rank = (a, b) => heightOf(b) - heightOf(a) || b.fps - a.fps || b.bitrate - a.bitrate;
  const videos = choices.filter(f => f.kind === 'video').sort(rank);
  const audios = choices.filter(f => f.kind === 'audio').sort((a, b) => Number(!!a.isDrc || /(?:^|&|_)drc(?:&|_|=|$)/.test(String(a.xtags || ''))) - Number(!!b.isDrc || /(?:^|&|_)drc(?:&|_|=|$)/.test(String(b.xtags || ''))) || b.bitrate - a.bitrate);
  if (!videos.length) throw new Error('این ویدیوی یوتیوب فرمت تصویری مستقیم و سازگار ندارد.');
  const wanted = Number(selected?.height) || 0;
  // The chosen height must not silently fall back to another resolution.
  const video = videos.find(f => wanted && heightOf(f) === wanted && (!selected.itag || Number(selected.itag) === Number(f.itag)))
    || videos.find(f => !wanted && selected?.itag && Number(f.itag) === Number(selected.itag))
    || (!wanted ? videos[0] : null);
  if (!video) throw new Error('کیفیت انتخاب‌شده برای این ویدیو در دسترس نیست؛ دوباره تلاش کن.');
  const audio = audios[0] || null;
  if (!audio) throw new Error('صدای سازگار (AAC) برای این ویدیو در دسترس نیست.');
  return { video, audio, height: heightOf(video), title: youtubeTitle(meta) };
}

export function youtubeVariantUri(itag, height) { return `yt:${height}:${itag}`; }
export function parseYoutubeVariantUri(uri) {
  const m = /^yt:(\d+):(\d+)$/.exec(String(uri || ''));
  return m ? { height: Number(m[1]), itag: Number(m[2]) } : null;
}
