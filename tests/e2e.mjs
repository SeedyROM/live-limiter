// End-to-end: real Chromium browser, real extension, real tab capture.
//   npm run build && node tests/e2e.mjs
// Env: E2E_AUDIBLE=1 (play through speakers; muted by default), CHROME_PATH (default: Brave), E2E_VIDEO (default: test-audio/e2e/tos.webm), E2E_OUT (screenshots dir)
//
// Flow: serve a local video page -> click the toolbar action (opens popup, grants tabCapture)
// -> press power in the popup -> read meters through the real message path for a few seconds
// -> switch preset + A/B -> power off -> offscreen document must be gone.

import puppeteer from 'puppeteer-core';
import http from 'node:http';
import { createReadStream, mkdtempSync, mkdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = path.resolve(import.meta.dirname, '..');
const EXT = path.join(root, 'dist/chrome-mv3');
const VIDEO = path.resolve(process.env.E2E_VIDEO ?? path.join(root, 'test-audio/e2e/tos.webm'));
const OUT = path.resolve(process.env.E2E_OUT ?? path.join(root, 'test-audio/e2e'));
const AUDIBLE = !!process.env.E2E_AUDIBLE;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[e2e]', ...a);

// --- tiny static server with Range support (media elements want it) -------------------------
const PAGE = `<!doctype html><title>e2e video</title><body style="margin:0;background:#000">
<video id=v src="/video.webm" autoplay loop playsinline style="width:100%"></video></body>`;
const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  if (req.url !== '/video.webm') return res.writeHead(404).end();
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
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const profile = mkdtempSync(path.join(tmpdir(), 'live-limiter-e2e-'));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: false, // toolbar popups need a real window
  pipe: true,
  enableExtensions: true,
  userDataDir: profile,
  defaultViewport: { width: 960, height: 540 },
  args: [
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--window-size=1000,700',
    // E2E_AUDIBLE=1 to actually hear the processed audio through your speakers
    ...(AUDIBLE ? [] : ['--mute-audio']),
  ],
});

const errors = [];
let readyInfo = null;
function watch(target) {
  const u = target.url();
  if (!u.startsWith('chrome-extension://')) return;
  const tag = u.split('/').pop();
  const attach = async () => {
    const w = target.type() === 'service_worker' ? await target.worker() : await target.asPage();
    w?.on('console', (msg) => {
      const text = msg.text();
      if (text.includes('[live-limiter]')) readyInfo = text;
      if (msg.type() === 'error' || msg.type() === 'warn') errors.push(`${tag}: ${text}`);
      log(`  console(${tag}) ${msg.type()}: ${text}`);
    });
    if ('on' in (w ?? {})) w.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
  };
  attach().catch(() => {});
}
browser.on('targetcreated', watch);
for (const t of browser.targets()) watch(t);

let exitCode = 0;
try {
  const ext = await browser.installExtension(EXT);
  const { id } = ext;
  log(`extension ${ext.id} (${ext.version}) in ${(await browser.version())}`);

  const page = (await browser.pages())[0] ?? (await browser.newPage());
  await page.goto(url);
  await page.waitForFunction(() => document.getElementById('v').currentTime > 0.5, { timeout: 15000 });
  log('video playing');

  // Click the toolbar icon -> popup.
  await ext.triggerAction(page);
  const popupTarget = await browser.waitForTarget((t) => t.url().endsWith('/popup.html'), { timeout: 10000 });
  const popup = await popupTarget.asPage();
  await popup.waitForSelector('#power');
  await popup.waitForFunction(() => document.getElementById('intensity-out').textContent !== '');
  await popup.screenshot({ path: path.join(OUT, 'popup-off.png') });

  // Power on.
  let popupClosedAt = null;
  popup.on('close', () => (popupClosedAt = Date.now()));
  const clickedAt = Date.now();
  await popup.click('#power');
  await popup
    .waitForFunction(
      () => document.getElementById('status').textContent === 'Processing' || !document.getElementById('error').hidden,
      { timeout: 15000 },
    )
    .catch((e) => log(`popup gone before status updated: ${e.message}`));
  if (!popup.isClosed()) {
    const err = await popup.$eval('#error', (e) => (e.hidden ? null : e.textContent));
    assert.equal(err, null, `popup error: ${err}`);
    await sleep(1500);
    if (!popup.isClosed()) await popup.screenshot({ path: path.join(OUT, 'popup-on.png') }).catch(() => {});
  }
  await sleep(500);
  log(popupClosedAt ? `!! popup closed ${popupClosedAt - clickedAt} ms after power click` : 'popup stayed open after power on');

  // Regression: the popup's meter loop used to die on the first empty reply after power-on and
  // only came back when the popup was reopened. Meters must come alive without reopening, survive
  // an off -> on cycle, and keep updating through A/B.
  if (!popup.isClosed()) {
    const leveler = '[data-meter=levelerDb] b';
    const metersLive = (what) =>
      popup.waitForFunction((s) => document.querySelector(s).textContent !== '—', { timeout: 5000 }, leveler)
        .then(() => log(`popup meters live ${what}`));
    await metersLive('after power on');
    await popup.click('#power'); // off
    await popup.waitForFunction(() => document.getElementById('status').textContent === 'Off', { timeout: 5000 });
    await popup.click('#power'); // on again
    await popup.waitForFunction(() => document.getElementById('status').textContent === 'Processing', { timeout: 15000 });
    await metersLive('after off -> on');
    await popup.click('#bypass');
    await sleep(400);
    await metersLive('in A/B bypass');
    await popup.click('#bypass');
    const err = await popup.$eval('#error', (e) => (e.hidden ? null : e.textContent));
    assert.equal(err, null, `popup error: ${err}`);
  }

  // Read meters through the real background -> offscreen path from a separate extension page,
  // so this works whether or not the popup is still open.
  const ctl = await browser.newPage();
  await ctl.goto(`chrome-extension://${ext.id}/popup.html`);
  const ctlTarget = ctl.target();
  const send = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  // (no "tabs" permission, so we can't look the tab up by URL; the background's state has it)
  const [tabId] = await ctl.evaluate(async () => (await chrome.storage.session.get('activeTabs')).activeTabs ?? []);
  assert.ok(Number.isInteger(tabId), 'background should have recorded the captured tab');
  const status = await send({ target: 'background', type: 'status', tabId });
  assert.equal(status.active, true, 'background should report the tab as active');
  assert.equal(status.site, '127.0.0.1', 'popup should have tied the session to the page hostname');
  const badge = () => ctl.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
  assert.equal(await badge(), 'ON');
  await page.bringToFront();

  async function sample(seconds, label) {
    const out = [];
    for (let i = 0; i < seconds * 4; i++) {
      await sleep(250);
      const m = await send({ target: 'background', type: 'meters', tabId });
      if (m) out.push(m);
    }
    assert.ok(out.length > 0, `${label}: no meters at all`);
    const f = (k, fn) => fn(...out.map((m) => m[k])).toFixed(1);
    log(
      `${label}: ${out.length} reads, ctx ${[...new Set(out.map((m) => m.ctxState))]}` +
        ` | in peak ${f('inPeakDb', Math.max)} dBFS -> out peak ${f('outPeakDb', Math.min)}..${f('outPeakDb', Math.max)} dBFS` +
        ` | LUFS in ${f('inputLufs', Math.min)}..${f('inputLufs', Math.max)} out ${f('outputLufs', Math.min)}..${f('outputLufs', Math.max)}` +
        ` | leveler ${f('levelerDb', Math.min)}..${f('levelerDb', Math.max)} dB` +
        ` | band GR min L/B/P/A ${f('lowGr', Math.min)}/${f('lowMidGr', Math.min)}/${f('highMidGr', Math.min)}/${f('highGr', Math.min)}` +
        ` | limiter GR min ${f('limiterGr', Math.min)}`,
    );
    return out;
  }

  // The first popup closes when the video tab takes focus; open a fresh one from the toolbar.
  const seenPopups = new Set([ctlTarget, popupTarget]);
  async function reopenPopup() {
    await ext.triggerAction(page);
    const t = await browser.waitForTarget((t) => t.url().endsWith('/popup.html') && !seenPopups.has(t), { timeout: 10000 });
    seenPopups.add(t);
    const p = await t.asPage();
    await p.waitForSelector('#power');
    return p;
  }

  const movie = await sample(8, 'movie 0.6');
  assert.ok(movie.length >= 20, 'meters should flow');
  assert.ok(movie.every((m) => m.ctxState === 'running'), 'AudioContext must be running (else nothing reaches the speakers)');
  // --mute-audio silences tabs *before* capture, so signal checks only mean something when audible.
  if (AUDIBLE) {
    assert.ok(movie.some((m) => m.inPeakDb > -40), 'captured tab audio should not be silent');
    assert.ok(movie.some((m) => m.outPeakDb > -30), 'processed output should not be silent');
    assert.ok(movie.every((m) => m.outPeakDb <= -0.9), 'output should respect the -1 dBTP ceiling');
    assert.ok(new Set(movie.map((m) => m.levelerDb.toFixed(2))).size > 3, 'leveler should be moving');
    // default settings with real signal on the meters (scripts/store-assets.sh uses this one)
    const shot = await reopenPopup();
    await shot.waitForFunction(() => document.getElementById('out-lufs').textContent !== '—', { timeout: 5000 });
    await sleep(1200);
    await shot.screenshot({ path: path.join(OUT, 'popup-movie.png') });
    await shot.close().catch(() => {});
    await page.bringToFront();
  } else {
    log('muted run: plumbing checked, signal checks skipped (E2E_AUDIBLE=1 to verify the audio itself)');
  }

  const settings = { ...status.settings };
  await send({ target: 'background', type: 'settings', tabId, settings: { ...settings, intensity: 1 } });
  await sample(5, 'wall 1.0');

  await send({ target: 'background', type: 'settings', tabId, settings: { ...settings, outputDb: 12, ceilingDb: -0.3 } });
  const hot = await sample(5, 'output +12 dB, ceiling -0.3');
  if (AUDIBLE) {
    assert.ok(hot.every((m) => m.outPeakDb <= -0.25), '+12 dB output must still respect the -0.3 dBTP ceiling');
    const avg = (a) => a.reduce((s, m) => s + m.outputLufs, 0) / a.length;
    assert.ok(avg(hot.slice(-8)) > avg(movie.slice(-8)) + 2, 'positive output gain should be louder');
    // The "limiting hard" LED must light in a reopened popup. It holds 1.5 s after each hit.
    const again = popup.isClosed() ? await reopenPopup() : popup;
    await again.waitForFunction(() => document.getElementById('limit-led').classList.contains('on'), { timeout: 5000 });
    await again.screenshot({ path: path.join(OUT, 'popup-limiting.png') }).catch(() => {});
    log('limiter LED lit in a reopened popup while limiting hard');
    await again.close().catch(() => {});
    await page.bringToFront();
  }

  await send({ target: 'background', type: 'settings', tabId, settings: { ...settings, bypass: true } });
  assert.equal(await badge(), 'A/B', 'badge should show bypass');
  const bypassed = await sample(3, 'bypass');
  if (AUDIBLE) {
    assert.ok(bypassed.some((m) => m.outPeakDb > -30), 'bypass should still play audio');
    assert.ok(new Set(bypassed.map((m) => m.inputLufs.toFixed(2))).size > 2, 'meters should keep moving in bypass');
  }
  assert.ok(bypassed.every((m) => !m.dspError), 'DSP must not have crashed');
  await send({ target: 'background', type: 'settings', tabId, settings: { ...settings, dialogDb: 3.5 } });
  const stored = await ctl.evaluate(async () => (await chrome.storage.local.get('sites')).sites ?? {});
  assert.equal(stored['127.0.0.1']?.dialogDb, 3.5, 'settings should be remembered for this site');
  assert.equal('bypass' in (stored['127.0.0.1'] ?? {}), false, 'A/B must not be remembered');
  log('per-site settings saved for 127.0.0.1');

  // Options page, driven like a person would: the site shows up, quiet hours covering this hour
  // flip the tab to its quiet profile (Wall of sound, 6 dB down from the day sound), switching
  // them off brings the day profile back, and Forget drops the site.
  const opts = await browser.newPage();
  await opts.goto(`chrome-extension://${ext.id}/options.html`);
  await opts.waitForSelector('li[data-site="127.0.0.1"]', { timeout: 5000 });
  const h = new Date().getHours();
  await opts.select('#from', String(h));
  await opts.select('#to', String((h + 1) % 24));
  await opts.click('#quiet');
  await opts.waitForFunction(() => document.getElementById('quiet-state').classList.contains('now'), { timeout: 3000 });
  const stNight = await ctl.evaluate(async () => (await chrome.storage.local.get('night')).night);
  assert.deepEqual(stNight, { enabled: true, fromHour: h, toHour: (h + 1) % 24 }, 'options switch should save the schedule');
  const atNight = await send({ target: 'background', type: 'status', tabId });
  assert.equal(atNight.nightNow, true, 'quiet hours should be active');
  assert.equal(atNight.settings.intensity, 1, 'first quiet hours on a site start at Wall of sound');
  assert.equal(atNight.settings.outputDb, settings.outputDb - 6, 'quiet profile is 6 dB down');
  assert.equal(atNight.settings.dialogDb, 3.5, 'quiet profile starts from the day sound');
  assert.equal(await ctl.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId).then((t) => t.includes('quiet hours')), true);
  await sample(2, 'quiet hours profile');
  // store screenshot with the default schedule rather than this test hour, on a late-night clock
  // (11 PM in this tab) so it reads "On now" whatever time the run happens
  const toEleven = (23 - new Date().getUTCHours() + 24) % 24;
  const offset = toEleven > 14 ? toEleven - 24 : toEleven; // Etc/GMT zones span UTC-12..UTC+14
  await opts.emulateTimezone(offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`);
  await opts.select('#from', '22');
  await opts.select('#to', '7');
  await sleep(300);
  await opts.screenshot({ path: path.join(OUT, 'options.png'), fullPage: true });
  await opts.emulateTimezone();
  await opts.click('#quiet');
  await opts.waitForFunction(() => !document.getElementById('quiet-state').classList.contains('now'), { timeout: 3000 });
  const day = await send({ target: 'background', type: 'status', tabId });
  assert.equal(day.nightNow, false);
  assert.equal(day.settings.intensity, settings.intensity, 'day profile restored');
  log('options: quiet hours switched profiles both ways');
  await opts.click('li[data-site="127.0.0.1"] button');
  await opts.waitForSelector('li[data-site="127.0.0.1"]', { hidden: true, timeout: 3000 });
  const afterForget = await ctl.evaluate(async () => (await chrome.storage.local.get('sites')).sites ?? {});
  assert.equal('127.0.0.1' in afterForget || 'night:127.0.0.1' in afterForget, false, 'forget should drop both profiles');
  log('options: forget removed the site');
  await opts.close();
  // The popup's Options link, from the real toolbar popup (not a tab).
  const linkPopup = await reopenPopup();
  await linkPopup.click('#options');
  const optTarget = await browser.waitForTarget((t) => t.url().endsWith('/options.html'), { timeout: 5000 });
  await (await optTarget.asPage()).close().catch(() => {});
  log('popup Options link opened the options page');
  await page.bringToFront();
  await send({ target: 'background', type: 'settings', tabId, settings });

  // Navigation without the optional "tabs" permission: a same-origin move keeps the site (activeTab
  // still lets us read it); a cross-origin one (127.0.0.1 -> localhost) hides the URL, so the tab is
  // marked stale and the tooltip says so, until the popup is opened there and tells us the site.
  const tabState = () => ctl.evaluate(async (id) => ((await chrome.storage.session.get('tabs')).tabs ?? {})[id], tabId);
  const playing = () => page.waitForFunction(() => document.getElementById('v')?.currentTime > 0.5, { timeout: 15000 });
  await page.goto(`${url}?same-origin`);
  await playing();
  await sleep(500);
  let ts = await tabState();
  assert.ok(ts, 'capture should survive a same-origin navigation');
  assert.equal(ts.site, '127.0.0.1');
  assert.ok(!ts.stale, 'same-origin navigation must not mark the tab stale');
  const other = url.replace('127.0.0.1', 'localhost');
  await page.goto(other);
  await playing();
  await ctl.waitForFunction(
    async (id) => ((await chrome.storage.session.get('tabs')).tabs ?? {})[id]?.stale === true,
    { timeout: 5000, polling: 200 },
    tabId,
  );
  ts = await tabState();
  assert.equal(ts.site, '127.0.0.1', 'the old site stays until we learn the new one');
  const staleTitle = await ctl.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId);
  assert.ok(staleTitle.includes('site changed'), `tooltip should say the site changed: ${staleTitle}`);
  const navMeters = await sample(2, 'after cross-origin navigation');
  assert.ok(navMeters.every((m) => m.ctxState === 'running' && !m.dspError), 'processing continues across navigation');
  const navPopup = await reopenPopup();
  await navPopup.waitForFunction(() => document.getElementById('site').textContent.includes('localhost'), { timeout: 5000 });
  ts = await tabState();
  assert.equal(ts.site, 'localhost', 'opening the popup should learn the new site');
  assert.ok(!ts.stale, 'and clear the stale flag');
  assert.ok(!(await ctl.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId)).includes('site changed'));
  await navPopup.close().catch(() => {});
  await page.bringToFront();
  log('navigation: same-origin kept the site, cross-origin marked it stale, the popup resolved it');

  const t0 =await page.evaluate(() => document.getElementById('v').currentTime);
  await sleep(1000);
  const t1 = await page.evaluate(() => document.getElementById('v').currentTime);
  assert.ok(t1 - t0 > 0.5, `video should keep playing (advanced ${(t1 - t0).toFixed(2)} s)`);

  log(readyInfo ?? 'no ready log captured');

  // Power off -> offscreen doc closed.
  const off = await send({ target: 'background', type: 'stop', tabId });
  assert.equal(off.ok, true);
  await sleep(500);
  const offscreenLeft = browser.targets().some((t) => t.url().endsWith('/offscreen.html'));
  assert.equal(offscreenLeft, false, 'offscreen document should close when no tab is processed');
  assert.equal(await badge(), '', 'badge cleared');
  log('power off ok, offscreen closed, badge cleared');

  // Keyboard shortcut (Alt+Shift+L). Synthetic key events may not reach browser-level accelerators,
  // so this only reports; the command handler shares start()/stop() with the popup path.
  await page.bringToFront();
  await page.keyboard.down('Alt');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyL');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Alt');
  await sleep(1500);
  const viaShortcut = await ctl.evaluate(async () => (await chrome.storage.session.get('activeTabs')).activeTabs ?? []);
  log(viaShortcut.includes(tabId) ? 'shortcut started processing' : 'shortcut not observable via synthetic keys (skipped)');
  if (viaShortcut.includes(tabId)) await send({ target: 'background', type: 'stop', tabId });

  const realErrors = errors.filter((e) => !/DevTools|favicon/.test(e));
  if (realErrors.length) log('console errors/warnings:\n  ' + realErrors.join('\n  '));
  log('PASS');
} catch (e) {
  exitCode = 1;
  console.error('[e2e] FAIL', e);
  if (errors.length) console.error('[e2e] console errors:\n  ' + errors.join('\n  '));
} finally {
  await browser.close().catch(() => {});
  server.close();
  rmSync(profile, { recursive: true, force: true });
  process.exit(exitCode);
}
