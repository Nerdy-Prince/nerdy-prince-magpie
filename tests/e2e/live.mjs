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
  const url = `${base}/noendlist/master.m3u8`;
  await page.evaluate(`await fetch('${url}'); return true;`);
  for (const route of ['panel','overlay']) {
    const id = await evaluate(`
      const tabId = window.__vgPanel.tabId;
      if ('${route}' === 'overlay') {
        const r = await chrome.runtime.sendMessage({type:'OVERLAY_DOWNLOAD',tabId,src:'${url}'});
        if (!r.live) throw Error(JSON.stringify(r));
        return r.jobId;
      }
      for(let i=0;i<150;i++) {
        const row = [...document.querySelectorAll('#items .item')].find(r=>r.querySelector('.item__title')?.title==='${url}');
        const btn = row?.querySelector('.live-btn:not([hidden])');
        if (btn) { btn.click(); break; }
        await new Promise(r=>setTimeout(r,200));
      }
      for(let i=0;i<50;i++) {
        const job = window.__vgPanel.jobs.find(j=>j.url==='${url}');
        if(job) return job.id;
        await new Promise(r=>setTimeout(r,200));
      }
      throw Error('No job: '+document.querySelector('#engine-status').textContent);`);
    const started = await waitForJob(evaluate,id,j=>j.recordedSec>=4 || !!j.error,{timeoutMs:30000});
    console.log(route,started.kind,started.state,started.recordedSec,started.error);
    assert.equal(started.kind,'live');
    assert.equal(started.state,'downloading');
    await evaluate(`return await chrome.runtime.sendMessage({type:'CANCEL_JOB',jobId:'${id}'});`);
    const job = await waitForJob(evaluate,id,j=>['done','failed','interrupted','unsupported'].includes(j.state),{timeoutMs:30000});
    console.log(route, job.state,job.stopReason,job.error);
    assert.equal(job.state,'done');
    const file = await evaluate(`return (await chrome.downloads.search({id:${job.downloadId}}))[0]?.filename;`);
    const streams = JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,height,codec_name','-of','json',file])).streams;
    console.log(streams);
    assert.ok(streams.some(s=>s.codec_type==='audio'));
    assert.ok(streams.some(s=>s.codec_type==='video'));
    execFileSync('ffmpeg',['-v','error','-xerror','-i',file,'-f','null','-']);
  }
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server) kill(server);
}
process.exit(process.exitCode || 0);
