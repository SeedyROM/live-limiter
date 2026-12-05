// End-to-end for the Firefox build: real Firefox, real add-on, the in-page engine
// (entrypoints/inpage.content.ts) on local pages.
//   npx wxt build -b firefox && node tests/e2e-firefox.mjs
// Env: FIREFOX_PATH (default /Applications/Firefox.app/Contents/MacOS/firefox), FF_HEADFUL=1,
//      E2E_VIDEO (default test-audio/e2e/tos.webm)
//
// Needs a Firefox recent enough for puppeteer's WebDriver BiDi add-on install (about 129+). Audio
// is silenced with media.volume_scale=0, which applies at the output: the meters still see signal.
//
// Toolbar popups can't be clicked over BiDi, so the popup page is opened in a tab (with a fixed
// moz-extension UUID) and the test sends the popup's messages from there, through the real
// background and content script. Flow: start on a video page -> meters show signal -> output trim
// and A/B reach the DSP -> navigate to another site: the tab follows it and processing resumes
// -> pages it can't process say why (and keep playing) -> stop -> media keeps playing.

import puppeteer from 'puppeteer-core';
import http from 'node:http';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = path.resolve(import.meta.dirname, '..');
const EXT = path.join(root, 'dist/firefox-mv2');
const VIDEO = path.resolve(process.env.E2E_VIDEO ?? path.join(root, 'test-audio/e2e/tos.webm'));
const FIREFOX = process.env.FIREFOX_PATH ?? '/Applications/Firefox.app/Contents/MacOS/firefox';
statSync(VIDEO); // run `npm run fetch-test-audio` if this throws
const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8')); // build first if this throws
const ID = manifest.browser_specific_settings.gecko.id;
const UUID = randomUUID();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[e2e-firefox]', ...a);

// --- two origins, same files: A = 127.0.0.1 (the site), B = localhost (another site) ---------
let B = '';
const page = (title, body) =>
  `<!doctype html><meta charset=utf-8><title>${title}</title><body style="margin:0;background:#000">${body}</body>`;
const video = (src, extra = '') => `<video id=v src="${src}" ${extra} autoplay loop playsinline width=480></video>`;
function handler(req, res) {
  const u = new URL(req.url, 'http://x');
  const pages = {
    '/': page('video', video('/video.webm')),
    // media from another origin without CORS: Web Audio would only get silence, so it's left alone
    '/xo.html': page('cross-origin', video(`${B}/video.webm`)),
    // no 'wasm-unsafe-eval': the DSP can't compile in this page
    '/csp.html': page('csp', video('/video.webm')),
  };
  if (pages[u.pathname]) {
    const csp = u.pathname === '/csp.html' ? { 'content-security-policy': "default-src 'self'" } : {};
    return res.writeHead(200, { 'content-type': 'text/html', ...csp }).end(pages[u.pathname]);
  }
  if (u.pathname !== '/video.webm') return res.writeHead(404).end();
  const size = statSync(VIDEO).size;
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
  if (!m) {
    res.writeHead(200, { 'content-type': 'video/webm', 'content-length': size, 'accept-ranges': 'bytes' });
    return createReadStream(VIDEO).pipe(res);
  }
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : size - 1;
  res.writeHead(206, {
    'content-type': 'video/webm',
    'content-length': end - start + 1,
    'content-range': `bytes ${start}-${end}/${size}`,
    'accept-ranges': 'bytes',
  });
  createReadStream(VIDEO, { start, end }).pipe(res);
}
const listen = async () => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return s;
};
const serverA = await listen();
const serverB = await listen();
const A = `http://127.0.0.1:${serverA.address().port}`;
B = `http://localhost:${serverB.address().port}`;

const browser = await puppeteer.launch({
  browser: 'firefox',
  executablePath: FIREFOX,
  headless: !process.env.FF_HEADFUL,
  // lets WebDriver BiDi navigate a tab to the add-on's moz-extension: popup page
  env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  extraPrefsFirefox: {
    'media.volume_scale': '0.0', // nothing plays aloud
    'media.autoplay.default': 0, // the test has no user gesture
    'media.autoplay.blocking_policy': 0,
    'media.autoplay.block-webaudio': false,
    'extensions.webextensions.uuids': JSON.stringify({ [ID]: UUID }),
  },
});

let exitCode = 0;
try {
  await browser.installExtension(EXT);
  log(`installed ${ID} (${(await browser.version())})`);

  const tab = (await browser.pages())[0] ?? (await browser.newPage());
  await tab.goto(`${A}/`);
  const time = () => tab.evaluate(() => document.getElementById('v')?.currentTime ?? -1);
  async function assertPlaying(what) {
    const t0 = await time();
    await sleep(800);
    const t1 = await time();
    assert.ok(t1 > t0, `${what}: media should keep playing (currentTime ${t0} -> ${t1})`);
  }
  await assertPlaying('before start');

  // The popup page, in a tab: same code, same messages.
  const ctl = await browser.newPage();
  // The page loads, but Firefox never reports an extension page's navigation as finished: don't
  // wait for that, wait for the popup to fill in.
  await ctl.goto(`moz-extension://${UUID}/popup.html`, { timeout: 3000 }).catch(() => {});
  await ctl.waitForFunction(() => document.getElementById('intensity-out').textContent !== '');
  const send = (msg) => ctl.evaluate((m) => browser.runtime.sendMessage(m), msg);
  const [{ id: tabId }] = await ctl.evaluate(() => browser.tabs.query({ url: 'http://127.0.0.1/*' }));
  const tabState = () => ctl.evaluate(async (id) => ((await browser.storage.session.get('tabs')).tabs ?? {})[id], tabId);
  const title = () => ctl.evaluate((id) => browser.browserAction.getTitle({ tabId: id }), tabId);
  const badge = () => ctl.evaluate((id) => browser.browserAction.getBadgeText({ tabId: id }), tabId);

  async function waitMeters(what, ok = (m) => m?.inPeakDb > -60, ms = 8000) {
    const until = Date.now() + ms;
    let m;
    while (Date.now() < until) {
      m = await send({ target: 'background', type: 'meters', tabId });
      if (ok(m)) return m;
      await sleep(150);
    }
    throw new Error(`${what}: no matching meters in ${ms} ms, last ${JSON.stringify(m)}`);
  }

  // --- start ----------------------------------------------------------------------------------
  const res = await send({ target: 'background', type: 'start', tabId, site: '127.0.0.1' });
  assert.deepEqual(res, { ok: true });
  assert.equal(await badge(), 'ON');
  let m = await waitMeters('after start');
  assert.equal(m.ctxState, 'running');
  log(`processing: in ${m.inPeakDb.toFixed(1)} dBFS peak, out ${m.outPeakDb.toFixed(1)}, leveler ${m.levelerDb.toFixed(1)} dB`);
  const status = await send({ target: 'background', type: 'status', tabId, site: '127.0.0.1' });
  assert.equal(status.active, true);
  assert.equal(status.site, '127.0.0.1');
  await assertPlaying('processing');

  // --- settings reach the DSP: -20 dB output trim must show up at the output peak -------------
  const loud = status.settings;
  let peaks = [];
  const outPeak = async (n = 12) => {
    peaks = [];
    for (let i = 0; i < n; i++) {
      peaks.push((await waitMeters('peaks')).outPeakDb);
      await sleep(100);
    }
    return Math.max(...peaks);
  };
  const before = await outPeak();
  await send({ target: 'background', type: 'settings', tabId, site: '127.0.0.1', settings: { ...loud, outputDb: -20 } });
  await sleep(600);
  const after = await outPeak();
  log(`output trim -20 dB: out peak ${before.toFixed(1)} -> ${after.toFixed(1)} dBFS`);
  assert.ok(after < before - 10, 'output trim should lower the output peak');
  // A/B: still measured, badge says so
  await send({ target: 'background', type: 'settings', tabId, site: '127.0.0.1', settings: { ...loud, bypass: true } });
  assert.equal(await badge(), 'A/B');
  await waitMeters('bypass');
  await send({ target: 'background', type: 'settings', tabId, site: '127.0.0.1', settings: loud });
  assert.equal(await badge(), 'ON');

  // --- navigation: follows the tab to the new site, and processing comes back on its own --------
  await tab.goto(`${B}/`);
  const until = Date.now() + 5000;
  while ((await tabState())?.site !== 'localhost' && Date.now() < until) await sleep(100);
  assert.equal((await tabState())?.site, 'localhost', 'should follow the tab to localhost');
  assert.ok((await title()).includes('on localhost'), `tooltip: ${await title()}`);
  m = await waitMeters('after navigating to localhost');
  log(`navigated to another site: followed it (${(await title())}), processing resumed`);

  // --- pages it can't process: say why, keep playing --------------------------------------------
  await tab.goto(`${A}/xo.html`);
  m = await waitMeters('cross-origin media', (m) => !!m?.notice);
  assert.match(m.notice, /another site/);
  await assertPlaying('cross-origin media (left alone)');
  log(`cross-origin media without CORS: left alone, notice "${m.notice}"`);

  await tab.goto(`${A}/csp.html`);
  m = await waitMeters('strict CSP', (m) => !!m?.notice);
  assert.match(m.notice, /security policy/);
  await assertPlaying('strict CSP page (left alone)');
  log(`page CSP without wasm-unsafe-eval: notice "${m.notice}"`);

  // --- stop: media keeps playing (routed straight to the speakers) ------------------------------
  await tab.goto(`${A}/`);
  await waitMeters('back on the video page');
  assert.deepEqual(await send({ target: 'background', type: 'stop', tabId }), { ok: true });
  assert.equal(await badge(), '');
  assert.equal(await send({ target: 'background', type: 'meters', tabId }), null);
  await assertPlaying('after stop');
  // and on again, same page (the element is already routed: it goes back through the DSP)
  assert.deepEqual(await send({ target: 'background', type: 'start', tabId, site: '127.0.0.1' }), { ok: true });
  await waitMeters('started again on the same page');
  await send({ target: 'background', type: 'stop', tabId });
  log('stop keeps the page playing; starting again on the same page works');

  log('PASS');
} catch (e) {
  exitCode = 1;
  console.error('[e2e-firefox] FAIL', e);
} finally {
  await browser.close().catch(() => {});
  serverA.close();
  serverB.close();
}
process.exit(exitCode);
