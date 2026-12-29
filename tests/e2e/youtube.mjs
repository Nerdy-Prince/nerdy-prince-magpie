// Real YouTube download through the installed extension in a throwaway profile.
// Uses the public player metadata from the watch page; no login or bypass.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {launch, openPanel, panelUrl, extensionId, waitForJob} from './harness.mjs';
const port = 8263;
const watch = 'https://www.youtube.com/watch?v=yYb6E49spEA';
let browser;
try {
  browser = await launch(port);
  const id = await extensionId(browser, port);
  const createPanel = await openPanel(browser, panelUrl(id));
  const tabId = await createPanel.evaluate(`const t=await chrome.tabs.create({url:'${watch}',active:true}); return t.id;`);
  const panel = await openPanel(browser, panelUrl(id) + '?tab=' + tabId);
  const evaluate = code => panel.evaluate(code);
  console.log('tab', tabId);
  // Wait for the content script to detect the watch page and resolve public metadata.
  let row = null;
  for (let i = 0; i < 120; i++) {
    const scan = await evaluate(`return await chrome.runtime.sendMessage({type:'GET_SCAN',tabId:${tabId}});`);
    const hit = (scan?.items || []).find(x => x.youtube?.id === 'yYb6E49spEA');
    if (hit) row = hit;
    if (hit?.youtube?.status === 'ready' && hit.videos?.length && hit.audios?.length) break;
    await new Promise(r => setTimeout(r, 500));
  }
  assert.ok(row?.youtube?.status === 'ready', 'YouTube row resolves ready: ' + JSON.stringify(row));
  assert.ok(row.videos.length >= 2, 'quality list has multiple resolutions');
  assert.ok(row.audios.some(a => /mp4a/.test(a.mime)), 'AAC audio available');
  assert.equal(JSON.stringify(row).includes('googlevideo'), false, 'signed URLs never persisted in scan');
  console.log('metadata ready', row.title, row.videos.map(v => v.height), row.audios[0]);
  // Wait for the panel UI row and quality selector.
  await evaluate(`await chrome.tabs.update(${tabId}, {active:true}); return true;`);
  await new Promise(r => setTimeout(r, 1500));
  let uiRow = null;
  for (let i = 0; i < 40; i++) {
    const rows = await evaluate(`return [...document.querySelectorAll('#items .item')].map(r => ({title:r.querySelector('.item__title')?.textContent, badge:r.querySelector('[data-badge]')?.textContent, opts:[...r.querySelectorAll('.variant option')].map(o=>({text:o.textContent, value:o.value}))})).filter(x => x.badge === 'YT');`);
    if (rows.length) { uiRow = rows[0]; break; }
    await new Promise(r => setTimeout(r, 300));
  }
  assert.ok(uiRow && uiRow.opts.length === row.videos.length, 'panel renders YT row + quality options: ' + JSON.stringify(uiRow));
  console.log('panel row', uiRow.title, uiRow.opts.map(o => o.text));
  const variants = await evaluate(`return await chrome.runtime.sendMessage({type:'YT_GET_VARIANTS', id:'yYb6E49spEA', url:'${watch}', tabId:${tabId}});`);
  assert.equal(variants.ok, true, JSON.stringify(variants));
  const selected = variants.variants.find(v => v.height === 720);
  assert.ok(selected, '720p available');
  // Start through the panel START_JOB path with explicit 720p selection.
  const started = await evaluate(`return await chrome.runtime.sendMessage({type:'START_JOB', tabId:${tabId}, item:${JSON.stringify(row)}, variant:${JSON.stringify(selected)}, mode:'download'});`);
  console.log('started', started.ok, started.job?.id, started.error);
  assert.equal(started.ok, true, JSON.stringify(started));
  const job = await waitForJob(evaluate, started.job.id, j => ['done', 'failed', 'unsupported'].includes(j.state), {timeoutMs: 180000});
  console.log('finished', {state:job.state, height:job.variant?.height, bytes:job.bytes, error:job.error, downloadId:job.downloadId, filename:job.filename});
  assert.equal(job.state, 'done', JSON.stringify(job.error));
  assert.equal(job.variant?.height, 720);
  const file = await evaluate(`return (await chrome.downloads.search({id:${job.downloadId}}))[0]?.filename;`);
  console.log('file', file);
  assert.ok(file && fs.existsSync(file), 'downloaded file exists');
  const streams = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_entries','stream=codec_type,codec_name,height,width,channels:format=duration,size','-of','json',file]).toString());
  console.log('streams', streams);
  assert.ok(streams.streams.some(s => s.codec_type === 'video' && s.codec_name === 'h264' && s.height === 720), '720p H.264 present');
  assert.ok(streams.streams.some(s => s.codec_type === 'audio' && s.codec_name === 'aac' && s.channels >= 1), 'AAC audio present');
  execFileSync('ffmpeg', ['-v','error','-xerror','-i',file,'-f','null','-'], {stdio:['pipe','pipe','pipe']});
  console.log('PASS panel download: H.264 720p + AAC stereo, full ffmpeg decode clean');
  // Also exercise one-click YouTube path (best quality) from the same test tab.
  const quick = await evaluate(`return await chrome.runtime.sendMessage({type:'START_YT_JOB', id:'yYb6E49spEA', url:'${watch}', tabId:${tabId}});`);
  console.log('one-click started', quick.ok, quick.jobId, quick.error);
  assert.equal(quick.ok, true, JSON.stringify(quick));
  const one = await waitForJob(evaluate, quick.jobId, j => ['done', 'failed', 'unsupported'].includes(j.state), {timeoutMs: 180000});
  console.log('one-click finished', {state:one.state, bytes:one.bytes, error:one.error, downloadId:one.downloadId});
  assert.equal(one.state, 'done', JSON.stringify(one.error));
  assert.equal(one.variant?.height, 1080, 'one-click uses highest available quality');
  assert.equal(one.youtube?.videoUrl, undefined, 'signed URLs are not persisted in the stored job');
  const oneFile = await evaluate(`return (await chrome.downloads.search({id:${one.downloadId}}))[0]?.filename;`);
  const oneStreams = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_entries','stream=codec_type,codec_name,height,width,channels:format=duration,size','-of','json',oneFile]).toString());
  console.log('one-click streams', oneStreams);
  assert.ok(oneStreams.streams.some(s => s.codec_type === 'video' && s.codec_name === 'h264' && s.height === 1080));
  assert.ok(oneStreams.streams.some(s => s.codec_type === 'audio' && s.codec_name === 'aac' && s.channels >= 1));
  execFileSync('ffmpeg', ['-v','error','-xerror','-i',oneFile,'-f','null','-'], {stdio:['pipe','pipe','pipe']});
  console.log('PASS one-click download: H.264 1080p + AAC stereo, full ffmpeg decode clean');
} catch (err) {
  console.error('FAIL', err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
process.exit(process.exitCode || 0);
