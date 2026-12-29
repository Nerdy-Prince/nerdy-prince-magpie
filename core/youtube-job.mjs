// Download two progressive MP4 tracks (video + AAC audio) and remux them.
// Network and OPFS live behind injected functions, so this core path is tested
// in Node and runs unchanged in the offscreen document.
import { mergeTrackFiles } from './engine.mjs';
import { ERROR, JobError } from './job.mjs';

// Avoid holding both full tracks and both sample arrays forever; at capture time
// the batch runs in the offscreen document. A larger download is refused with a
// truthful message instead of an OOM or a silent video-only file.
export const YOUTUBE_MAX_TRACK = 380 * 1024 * 1024;
export const YOUTUBE_MAX_TOTAL = 720 * 1024 * 1024;

export async function fetchRanged(url, expected, { fetchImpl = fetch, signal, onProgress = () => {}, chunk = 4 * 1024 * 1024, retries = 3 } = {}) {
  const total = Number(expected) || 0;
  const chunks = [];
  let received = 0;
  const request = async (start, end) => {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new JobError(ERROR.CANCELLED, 'cancelled');
      try {
        const res = await fetchImpl(url, { headers: { Range: `bytes=${start}-${end}` }, signal });
        if (res.status !== 206) throw new JobError(res.status === 403 || res.status === 404 ? ERROR.HTTP_403 : ERROR.NETWORK, `HTTP ${res.status} for track range`);
        const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') || '');
        if (!cr || Number(cr[1]) !== start || Number(cr[2]) !== end) throw new JobError(ERROR.RANGE_MISMATCH, 'server returned an unexpected track range');
        if (total && Number(cr[3]) !== total) throw new JobError(ERROR.RANGE_MISMATCH, 'track size changed');
        return new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        if (attempt >= retries || signal?.aborted || e?.code === ERROR.RANGE_MISMATCH || e?.code === ERROR.CANCELLED) throw e;
        await new Promise((r, rej) => { const t = setTimeout(r, 700 * (attempt + 1)); signal?.addEventListener('abort', () => { clearTimeout(t); rej(new JobError(ERROR.CANCELLED, 'cancelled')); }, { once: true }); });
      }
    }
  };
  if (total <= 0) {
    const res = await fetchImpl(url, { signal });
    if (!res.ok) throw new JobError(ERROR.NETWORK, `HTTP ${res.status}`);
    const data = new Uint8Array(await res.arrayBuffer());
    onProgress(data.byteLength, data.byteLength);
    return data;
  }
  for (let start = 0, i = 0; start < total; start += chunk, i++) {
    const end = Math.min(total - 1, start + chunk - 1);
    const part = await request(start, end);
    if (part.byteLength !== end - start + 1) throw new JobError(ERROR.RANGE_MISMATCH, 'short track range');
    chunks.push(part); received += part.byteLength;
    onProgress(received, total);
  }
  const out = new Uint8Array(total);
  for (let i = 0, off = 0; i < chunks.length; off += chunks[i].byteLength, i++) out.set(chunks[i], off);
  return out;
}

/** Runs two tracks with bounded retries and merges without re-encoding. */
export async function runYoutubeTracks(videoUrl, audioUrl, sizes, opts) {
  const vSize = Number(sizes?.video) || 0, aSize = Number(sizes?.audio) || 0;
  if (vSize > YOUTUBE_MAX_TRACK || aSize > YOUTUBE_MAX_TRACK || vSize + aSize > YOUTUBE_MAX_TOTAL) {
    throw new JobError(ERROR.UNSUPPORTED_FORMAT, 'حجم این ویدیو برای ادغام در حافظه بیش از حد مجاز است؛ کیفیت پایین‌تر را انتخاب کن.');
  }
  const onProgress = opts.onProgress || (() => {});
  const bytes = { video: 0, audio: 0 };
  const scale = () => onProgress(bytes.video + bytes.audio, (vSize || 0) + (aSize || 0));
  let video, audio;
  try {
    [video, audio] = await Promise.all([
      fetchRanged(videoUrl, vSize, { ...opts, onProgress: n => { bytes.video = n; scale(); } }),
      fetchRanged(audioUrl, aSize, { ...opts, onProgress: n => { bytes.audio = n; scale(); } }),
    ]);
  } catch (e) {
    if (e?.code === ERROR.HTTP_403 || e?.code === ERROR.HTTP_404) throw new JobError(e.code, 'نشانی امضاشدهٔ یوتیوب منقضی شد؛ لینک صفحه را دوباره باز یا صفحه را تازه کن.');
    throw e;
  }
  let merged;
  try { merged = mergeTrackFiles(video, audio); }
  catch (e) { throw new JobError(ERROR.VERIFY_FAILED, `ادغام تصویر و صدا ناموفق بود: ${(e && e.message) || e}`); }
  return merged;
}
