import { KIND } from './classify.mjs';
import { isAudioRenditionUrl } from './hls.mjs';

function folder(url) {
  try { return new URL('.', url).href; } catch { return ''; }
}

// Only rank rows already scoped to the player. An ancestor beats its children,
// not the other way around; an inspected master is stronger evidence still.
export function pickOverlayRow(rows, masters) {
  if (!rows?.length) return null;
  const video = rows.filter(i => i && !i.audioRendition && !isAudioRenditionUrl(i.url));
  const pool = video.length ? video : rows.filter(Boolean);
  const dirs = pool.filter(i => i.kind === KIND.HLS).map(i => folder(i.url));
  function rank(i) {
    if (i.kind !== KIND.HLS) return i.kind === KIND.DASH ? 3 : i.kind === KIND.DIRECT ? 4 : 5;
    if (masters.has(i.url)) return 0;
    const dir = folder(i.url);
    return dir && dirs.some(d => d !== dir && d.startsWith(dir)) ? 1 : 2;
  }
  return pool.sort((a,b) => rank(a) - rank(b) || (b.discoveredAt || 0) - (a.discoveredAt || 0))[0] || null;
}

// Resource Timing often identifies just the playing rendition. Directories
// narrow the probe set, but only a manifest can establish parentage.
export async function resolveOverlayHls(item, rows, masters, inspect) {
  const dir = folder(item.url);
  const candidates = rows.filter(i => {
    if (!i || i.kind !== KIND.HLS || i.placeholder || i.url === item.url || i.audioRendition) return false;
    const parent = folder(i.url);
    return parent && dir.startsWith(parent);
  }).sort((a,b) => Number(masters.has(b.url)) - Number(masters.has(a.url)) ||
    folder(a.url).length - folder(b.url).length || (b.discoveredAt || 0) - (a.discoveredAt || 0));
  const probes = [item, ...candidates.slice(0, 3)];
  const results = await Promise.all(probes.map(async row => {
    try { return await inspect(row.url); } catch { return null; }
  }));
  let index = 0;
  if (results[0]?.type !== 'master') {
    const owners = results.flatMap((info, i) => {
      if (!i || !info?.ok || info.type !== 'master') return [];
      const tracks = [...(info.variants || []), ...(info.renditions || [])];
      return tracks.some(t => t.uri === item.url) ? [i] : [];
    });
    if (owners.length === 1) index = owners[0];
  }
  const info = results[index];
  return { item: probes[index], live: !!info?.ok && info.isLive === true,
    variant: info?.ok && info.type === 'master' ? info.best || null : null };
}
