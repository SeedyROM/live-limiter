import { DEFAULT_SETTINGS, type BgMessage, type Meters, type Settings, type TabStatus } from '@/utils/messages';
import { intensityLabel, siteKey } from '@/utils/profiles';
import { within } from '@/utils/quietly';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <R = any>(msg: BgMessage): Promise<R> => browser.runtime.sendMessage(msg);
const NO_ANSWER = { ok: false, error: "Live Limiter didn't respond. Reload the page and try again." };

const power = $<HTMLButtonElement>('power');
const statusEl = $('status');
const errorEl = $('error');
const intensity = $<HTMLInputElement>('intensity');
const dialog = $<HTMLInputElement>('dialog');
const output = $<HTMLInputElement>('output');
const ceiling = $<HTMLInputElement>('ceiling');
const bypass = $<HTMLButtonElement>('bypass');
const presets = [...document.querySelectorAll<HTMLButtonElement>('[data-preset]')];

let tabId = -1;
let site = '';
let active = false;
let settings: Settings = { ...DEFAULT_SETTINGS };
/** quiet hours (set up on the Options page) are on right now: these are the site's quiet settings */
let quietNow = false;

// Output level: -40..0 dBFS scale. Fill = short-term output LUFS, tick = sample-peak hold.
const SCALE_DB = 40;
const pos = (db: number) => `${Math.max(0, Math.min(100, ((db + SCALE_DB) / SCALE_DB) * 100))}%`;

function render() {
  power.setAttribute('aria-pressed', String(active));
  statusEl.textContent = active ? (settings.bypass ? 'Bypassed' : quietNow ? 'Quiet hours' : 'Processing') : 'Off';
  statusEl.classList.toggle('on', active && !settings.bypass);
  statusEl.classList.toggle('quiet', active && !settings.bypass && quietNow);
  document.body.classList.toggle('disabled', !active);

  intensity.value = String(settings.intensity);
  $('intensity-out').textContent = `${intensityLabel(settings.intensity)} · ${Math.round(settings.intensity * 100)}%`;
  dialog.value = String(settings.dialogDb);
  $('dialog-out').textContent = `+${settings.dialogDb.toFixed(1)} dB`;
  output.value = String(settings.outputDb);
  const o = settings.outputDb;
  // above 0 dB the extra gain goes *into* the limiter (louder, never clips); below 0 it's a plain trim
  $('output-out').textContent = `${o > 0 ? '+' : ''}${o.toFixed(1)} dB${o > 0 ? ' · into limiter' : ''}`;
  ceiling.value = String(settings.ceilingDb);
  const c = settings.ceilingDb;
  $('ceiling-out').textContent = `${c.toFixed(1)} dBTP${c > -0.5 ? ' · risky over Bluetooth' : ''}`;
  $('out-bar').style.setProperty('--ceil', pos(c));
  for (const b of presets) b.classList.toggle('active', Math.abs(Number(b.dataset.preset) - settings.intensity) < 0.02);
  bypass.setAttribute('aria-pressed', String(settings.bypass));
  bypass.textContent = settings.bypass ? 'A/B: original (bypassed)' : 'A/B: processed';

  const which = quietNow ? 'Quiet-hours settings' : 'Settings';
  $('site').textContent = site ? `${which} for ${site}` : `${which} for this page`;
}

function showError(msg: string | null) {
  errorEl.hidden = !msg;
  errorEl.textContent = msg ?? '';
}

let pushTimer: number | undefined;
function update(patch: Partial<Settings>) {
  settings = { ...settings, ...patch };
  render();
  // coalesce slider drags
  clearTimeout(pushTimer);
  pushTimer = window.setTimeout(() => void send({ target: 'background', type: 'settings', tabId, site, settings }), 30);
}

async function load() {
  const st = await send<TabStatus>({ target: 'background', type: 'status', tabId, site });
  active = st.active;
  settings = { ...DEFAULT_SETTINGS, ...st.settings };
  quietNow = st.nightNow;
  site = st.site;
  if (st.shortcut) {
    $('shortcut').textContent = `${st.shortcut} toggles`;
    power.title = `Process this tab's audio (${st.shortcut})`;
  }
  render();
}

power.addEventListener('click', async () => {
  power.disabled = true;
  showError(null);
  const res = await within(
    send<{ ok: boolean; error?: string }>(active ? { target: 'background', type: 'stop', tabId } : { target: 'background', type: 'start', tabId, site }),
    10_000, // longer than the background's own time limits add up to
    NO_ANSWER,
  ).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
  power.disabled = false;
  if (!res?.ok) {
    showError(res?.error ?? 'Something went wrong');
    return;
  }
  // reload: starting picks up this site's saved profile (and resets A/B)
  await load();
});

intensity.addEventListener('input', () => update({ intensity: Number(intensity.value) }));
dialog.addEventListener('input', () => update({ dialogDb: Number(dialog.value) }));
output.addEventListener('input', () => update({ outputDb: Number(output.value) }));
output.addEventListener('dblclick', () => update({ outputDb: 0 }));
ceiling.addEventListener('input', () => update({ ceilingDb: Number(ceiling.value) }));
ceiling.addEventListener('dblclick', () => update({ ceilingDb: -1 }));
bypass.addEventListener('click', () => update({ bypass: !settings.bypass }));
for (const b of presets) b.addEventListener('click', () => update({ intensity: Number(b.dataset.preset) }));
// openOptionsPage needs the manifest's options_ui, which Chrome only re-reads when the extension is
// reloaded (popup files are read fresh). Fall back to opening the page directly so the link always works.
$('options').addEventListener('click', async () => {
  try {
    await browser.runtime.openOptionsPage();
  } catch {
    await browser.tabs.create({ url: browser.runtime.getURL('/options.html') });
  }
  window.close();
});

// Meters
type BarMeter = 'levelerDb' | 'lowGr' | 'lowMidGr' | 'highMidGr' | 'highGr' | 'limiterGr';
const meterEls = new Map(
  [...document.querySelectorAll<HTMLElement>('[data-meter]')].map((el) => [el.dataset.meter as BarMeter, el]),
);
function drawMeters(m: Meters | null) {
  for (const [key, el] of meterEls) {
    const v = m ? m[key] : 0;
    const bar = el.querySelector('i')!;
    const label = el.querySelector('b')!;
    if (key === 'levelerDb') {
      // bipolar, ±20 dB
      bar.classList.toggle('neg', v < 0);
      bar.style.width = `${Math.min(50, (Math.abs(v) / 20) * 50)}%`;
      label.textContent = m ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}` : '—';
    } else {
      bar.style.width = `${Math.min(100, (-v / 15) * 100)}%`;
      label.textContent = m ? v.toFixed(1) : '—';
    }
  }
  drawLevel(m);
}

const fmt = (v: number | undefined, floor = -70) => (v !== undefined && v > floor ? v.toFixed(1) : '—');
let peakHold = -120;
// Limiter LED: on above 6 dB of gain reduction, held 1.5 s after the last hit so it reads as a state, not a flicker
const LED_HOLD_MS = 1500;
let ledUntil = 0;
function drawLevel(m: Meters | null) {
  // hold the peak, fall back ~5 dB/s at 60 ms polls
  peakHold = m && Number.isFinite(m.outPeakDb) ? Math.max(m.outPeakDb, peakHold - 0.3) : -120;
  $('out-fill').style.width = m && m.outputLufs > -70 ? pos(m.outputLufs) : '0%';
  const tick = $('out-peak');
  tick.style.left = pos(peakHold);
  tick.style.opacity = peakHold > -SCALE_DB ? '1' : '0';
  $('out-lufs').textContent = fmt(m?.outputLufs);
  $('out-lufs2').textContent = fmt(m?.outputLufs);
  $('in-lufs').textContent = settings.bypass ? '—' : fmt(m?.inputLufs);
  $('out-peak-db').textContent = peakHold > -70 ? `${peakHold.toFixed(1)} dBFS` : '—';
  const now = performance.now();
  if (m && !settings.bypass && m.limiterGr < -6) ledUntil = now + LED_HOLD_MS;
  if (!m || settings.bypass) ledUntil = 0;
  $('limit-led').classList.toggle('on', now < ledUntil);
}

async function pollMeters() {
  // Reschedule no matter what: one bad reply must not stop the meters for the popup's lifetime.
  try {
    const res = active ? await send<Partial<Meters> | null>({ target: 'background', type: 'meters', tabId }).catch(() => null) : null;
    if (res?.dspError) showError(`${res.dspError}. Audio is playing unprocessed; turn off and on again.`);
    // Firefox/Safari: this page's audio can't be reached (DRM, another site's media, page policy)
    else if (res?.notice) showError(res.notice);
    // right after power-on there's no reading yet: draw empty until a full meters object arrives
    drawMeters(typeof res?.levelerDb === 'number' ? (res as Meters) : null);
  } finally {
    setTimeout(pollMeters, 60);
  }
}

(async () => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id ?? -1;
  // tab.url is readable because opening the popup grants activeTab for this tab
  site = siteKey(tab?.url);
  await load();
  pollMeters();
})();
