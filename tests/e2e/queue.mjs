import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {startFixtureServer, launch, openSidePanel, waitForJob, kill} from './harness.mjs';
const port = 8235;
const base = 'http://127.0.0.1:8335';
let browser, server;
try {
  server = await startFixtureServer(8335);
  browser = await launch(port);
  const pageUrl = `${base}/pages/plain.html`;
  const page = await browser.newPage(pageUrl);
  await page.goto(pageUrl);
  const panel = await openSidePanel(browser, {pageUrl, port});
  const evaluate = code => panel.evaluate(code);
  await page.evaluate(`for (const file of ['master','video','audio']) await fetch('${base}/hls_split/'+file+'.m3u8'); return true;`);
  const target = await evaluate(`
    const tabId = window.__vgPanel.tabId;
    for(let i=0;i<50;i++) {
      const {items}=await chrome.runtime.sendMessage({type:'GET_SCAN',tabId});
      if(items.some(x=>x.url.endsWith('/hls_split/master.m3u8'))) break;
      await new Promise(r=>setTimeout(r,100));
    }
    return {tabId};`);
  for (const [child, master] of [['hls_split/video', 'hls_split/master'], ['hls_ts/v0/index', 'hls_ts/master']]) {
    await page.evaluate(`await fetch('${base}/${master}.m3u8'); await fetch('${base}/${child}.m3u8'); return true;`);
    const res = await evaluate(`return await chrome.runtime.sendMessage({type:'OVERLAY_DOWNLOAD',tabId:${target.tabId},src:'${base}/${child}.m3u8'});`);
    assert.ok(res?.jobId, JSON.stringify(res));
    const job = await waitForJob(evaluate,res.jobId,j=>['done','failed','unsupported'].includes(j.state),{timeoutMs:30000});
    console.log(job.state,job.url,job.variant?.height,job.error);
    assert.equal(job.url,`${base}/${master}.m3u8`);
    assert.equal(job.variant.height,270);
    assert.equal(job.state,'done');
    const file = await evaluate(`return (await chrome.downloads.search({id:${job.downloadId}}))[0]?.filename;`);
    const streams = JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,height,codec_name','-of','json',file])).streams;
    console.log(streams);
    assert.ok(streams.some(s=>s.codec_type==='audio'));
    assert.ok(streams.some(s=>s.codec_type==='video' && s.height===job.variant.height));
  }
  const trace = await evaluate(`
    const fixture={id:'race',title:'race',revision:1,state:'downloading',createdAt:Date.now()};
    let original;
    const samples=[];
    for (const [done,state] of [[8,'downloading'],[2,'downloading'],[2,'done']]) {
      await chrome.storage.local.set({jobs:[{...fixture,state,revision:state==='done'?2:1,progress:{segmentsTotal:10,segmentsDone:done}}]});
      await new Promise(r=>setTimeout(r,250));
      const rail=document.querySelector('[data-key="race"] [data-rail]');
      original ||= rail;
      samples.push([rail===original,rail?.getAttribute('aria-valuenow'),!!rail?.querySelector('.rail__fill')]);
    }
    return samples;`);
  console.log(trace);
  assert.deepEqual(trace, ['80','80','100'].map(x=>[true,x,true]));
} finally {
  if (browser) await browser.close();
  if (server) kill(server);
}

process.exit(0);
