// Options: quiet hours schedule, remembered sites, following navigation, the shortcut. Reads storage directly; every write
// goes through the background so it stays the only writer (and processing tabs update at once).

import { DEFAULT_NIGHT, type BgMessage, type NightSchedule, type Profile } from '@/utils/messages';
import { inNight, intensityLabel } from '@/utils/profiles';
import { quietly } from '@/utils/quietly';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <R = any>(msg: BgMessage): Promise<R> => browser.runtime.sendMessage(msg);

const quiet = $<HTMLInputElement>('quiet');
const from = $<HTMLSelectElement>('from');
const to = $<HTMLSelectElement>('to');
const forgetAll = $<HTMLButtonElement>('forget-all');

let night: NightSchedule = { ...DEFAULT_NIGHT };

// hours in the browser's own clock format ("10 PM" / "22")
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' });
for (const sel of [from, to]) for (let h = 0; h < 24; h++) sel.add(new Option(hourLabel(h), String(h)));

function renderQuiet() {
  quiet.checked = night.enabled;
  from.value = String(night.fromHour);
  to.value = String(night.toHour);
  $('quiet-card').classList.toggle('off', !night.enabled);
  const state = $('quiet-state');
  const now = inNight(night, new Date().getHours());
  state.classList.toggle('now', now);
  state.textContent = !night.enabled
    ? 'Off. Sites always use their daytime settings.'
    : night.fromHour === night.toHour
      ? 'Pick two different hours.'
      : now
        ? `On now, until ${hourLabel(night.toHour)}. Tabs you're processing are using their quiet profiles.`
        : `Starts at ${hourLabel(night.fromHour)}.`;
}

async function setNight(patch: Partial<NightSchedule>) {
  night = { ...night, ...patch };
  renderQuiet();
  await send({ target: 'background', type: 'night', night });
}

const summary = (p: Profile) => {
  const parts = [
    `<b>${intensityLabel(p.intensity)} ${Math.round(p.intensity * 100)}%</b>`,
    `dialogue +${p.dialogDb.toFixed(1)} dB`,
    `output ${p.outputDb > 0 ? '+' : ''}${p.outputDb.toFixed(1)} dB`,
  ];
  if (p.ceilingDb !== -1) parts.push(`ceiling ${p.ceilingDb.toFixed(1)} dBTP`);
  return parts.join(' · ');
};

function renderSites(sites: Record<string, Profile>) {
  // storage keeps keys in least- to most-recently-saved order: show the newest first
  const order: string[] = [];
  for (const k of Object.keys(sites).reverse()) {
    const site = k.replace(/^night:/, '');
    if (!order.includes(site)) order.push(site);
  }
  const list = $('sites');
  list.replaceChildren(
    ...order.map((site) => {
      const li = document.createElement('li');
      li.dataset.site = site;
      const name = document.createElement('span');
      name.className = 'site';
      name.textContent = site;
      li.append(name);
      for (const [k, label, cls] of [
        [site, 'Day', 'sum'],
        [`night:${site}`, 'Quiet hours', 'sum quiet'],
      ] as const) {
        const p = sites[k];
        if (!p) continue;
        const s = document.createElement('span');
        s.className = cls;
        s.innerHTML = `${label}: ${summary(p)}`; // only numbers and our own labels
        li.append(s);
      }
      const btn = document.createElement('button');
      btn.className = 'btn';
      btn.textContent = 'Forget';
      btn.title = `Forget the settings for ${site}`;
      btn.addEventListener('click', () => void send({ target: 'background', type: 'forget', site }));
      li.append(btn);
      return li;
    }),
  );
  $('no-sites').hidden = order.length > 0;
  forgetAll.disabled = order.length === 0;
}

async function load() {
  const { night: n, sites } = await browser.storage.local.get(['night', 'sites']);
  night = { ...DEFAULT_NIGHT, ...(n as Partial<NightSchedule> | undefined) };
  renderQuiet();
  renderSites((sites as Record<string, Profile> | undefined) ?? {});
}

async function loadShortcut() {
  const cmd = ((await quietly(() => browser.commands?.getAll())) ?? []).find((c) => c.name === 'toggle-processing');
  const el = $('shortcut-text');
  if (cmd?.shortcut) {
    const k = document.createElement('kbd');
    k.textContent = cmd.shortcut;
    el.replaceChildren(k, ' turns processing on or off for the current tab, without opening the popup.');
  } else {
    el.textContent = 'No shortcut set (another extension may have taken it). Set one to turn processing on or off without opening the popup.';
  }
}

quiet.addEventListener('change', () => void setNight({ enabled: quiet.checked }));
from.addEventListener('change', () => void setNight({ fromHour: Number(from.value) }));
to.addEventListener('change', () => void setNight({ toHour: Number(to.value) }));

// two-step so one stray click can't wipe everything
let armTimer: number | undefined;
forgetAll.addEventListener('click', () => {
  if (!forgetAll.classList.contains('armed')) {
    forgetAll.classList.add('armed');
    forgetAll.textContent = 'Click again to forget all';
    armTimer = window.setTimeout(disarm, 4000);
    return;
  }
  disarm();
  void send({ target: 'background', type: 'forget' });
});
function disarm() {
  clearTimeout(armTimer);
  forgetAll.classList.remove('armed');
  forgetAll.textContent = 'Forget all';
}

// Chromium only: following navigation needs the optional "tabs" permission, asked for only here,
// on a click. Firefox and Safari already see the site through the content script's host access.
const INPAGE = import.meta.env.FIREFOX || import.meta.env.SAFARI;
$('follow-card').hidden = INPAGE;
const follow = $<HTMLInputElement>('follow');
const TABS: Browser.permissions.Permissions = { permissions: ['tabs'] };
async function renderFollow() {
  const on = await browser.permissions.contains(TABS);
  follow.checked = on;
  $('follow-state').textContent = on
    ? 'On. Processing tabs switch profiles as they move between sites.'
    : "Off. After moving to another site, a tab's toolbar tooltip says the site changed until you open the popup.";
}
follow.addEventListener('change', async () => {
  try {
    if (follow.checked) await browser.permissions.request(TABS);
    else await browser.permissions.remove(TABS);
  } finally {
    await renderFollow(); // a declined prompt flips the switch back
  }
});
if (!INPAGE) {
  browser.permissions.onAdded.addListener(() => void renderFollow());
  browser.permissions.onRemoved.addListener(() => void renderFollow());
}

// Where shortcuts are changed: a chrome:// page in Chromium, a Firefox add-ons dialog (Firefox
// 137+ can open it). Safari has no such page, nor do older Firefox versions: no button there.
const commands = browser.commands as typeof browser.commands & { openShortcutSettings?: () => Promise<void> };
const editShortcut = !INPAGE
  ? () => browser.tabs.create({ url: 'chrome://extensions/shortcuts' })
  : commands?.openShortcutSettings && (() => commands.openShortcutSettings!());
$('shortcut-edit').hidden = !editShortcut;
if (editShortcut) $('shortcut-edit').addEventListener('click', () => void editShortcut());

browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ('sites' in changes || 'night' in changes)) void load();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    renderQuiet();
    void loadShortcut();
  }
});
setInterval(renderQuiet, 60_000); // "On now" / "Starts at" follows the clock

void load();
void loadShortcut();
if (!INPAGE) void renderFollow();
