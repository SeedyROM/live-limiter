// Background: starts and stops processing per tab, routes popup messages, remembers settings per
// site, switches to quiet-hours profiles on schedule, handles the shortcut.
//
// Two engines, picked at build time:
//  - Chromium (MV3 service worker): tab capture, processed in an offscreen document.
//  - Firefox and Safari (MV2 background page): no tabCapture or offscreen documents there, so the
//    content script (entrypoints/inpage.content.ts) processes the page's own media in the page.

import {
  DEFAULT_NIGHT,
  type BgMessage,
  type HelloReply,
  type InpageMessage,
  type NightSchedule,
  type OffscreenEvent,
  type OffscreenMessage,
  type Settings,
  type TabStatus,
} from '@/utils/messages';
import { quietly, within } from '@/utils/quietly';
import { forgetSite, inNight, intensityLabel, navUpdate, resolveProfile, saveProfile, siteKey, toProfile, type ProfileStore } from '@/utils/profiles';

const OFFSCREEN_PATH = '/offscreen.html';
const COMMAND = 'toggle-processing';
const NIGHT_ALARM = 'night-check';
const INPAGE = import.meta.env.FIREFOX || import.meta.env.SAFARI;

/** Per processed tab, in session storage (the worker can be torn down at any time). */
interface TabState {
  site: string;
  night: boolean;
  bypass: boolean;
  /** It navigated to a site we can't see (no "tabs" permission): `site` is the old one. */
  stale?: boolean;
}

export default defineBackground(() => {
  // One state change at a time: a slider drag, the night alarm and the shortcut can otherwise
  // interleave their read-modify-write of session storage. Taken only at the event entry points.
  let queue: Promise<unknown> = Promise.resolve();
  const locked = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  // --- state ------------------------------------------------------------------------------------
  // storage.session where there is one (Chrome 102, Firefox 115, Safari 16.4); a persistent
  // background page can keep it in memory otherwise.
  const memory: Record<string, unknown> = {};
  const session = {
    get: async (k: string) => (browser.storage.session ? (await browser.storage.session.get(k))[k] : memory[k]),
    set: async (k: string, v: unknown) => (browser.storage.session ? browser.storage.session.set({ [k]: v }) : void (memory[k] = v)),
  };
  const tabStates = async (): Promise<Record<string, TabState>> => ((await session.get('tabs')) as Record<string, TabState> | undefined) ?? {};
  const setTabStates = (tabs: Record<string, TabState>) => session.set('tabs', tabs);
  // kept for tests and older builds that read it
  const syncActiveList = (tabs: Record<string, TabState>) => session.set('activeTabs', Object.keys(tabs).map(Number));

  async function loadStore(): Promise<ProfileStore> {
    const { sites, settings, lastNight } = await browser.storage.local.get(['sites', 'settings', 'lastNight']);
    return { sites: (sites as ProfileStore['sites']) ?? {}, last: settings as ProfileStore['last'], lastNight: lastNight as ProfileStore['lastNight'] };
  }
  async function getNight(): Promise<NightSchedule> {
    const { night } = await browser.storage.local.get('night');
    return { ...DEFAULT_NIGHT, ...(night as Partial<NightSchedule> | undefined) };
  }
  const nightNow = async () => inNight(await getNight(), new Date().getHours());

  async function settingsFor(site: string, night: boolean, bypass: boolean): Promise<Settings> {
    return { ...resolveProfile(await loadStore(), site, night), bypass };
  }

  // --- engines ----------------------------------------------------------------------------------
  interface Engine {
    start(tabId: number, settings: Settings): Promise<void>;
    /** `was`: the tab was being processed; `last`: no tab is anymore */
    stop(tabId: number, was: boolean, last: boolean): Promise<void>;
    settings(tabId: number, settings: Settings): Promise<void>;
    meters(tabId: number): Promise<unknown>;
  }

  async function hasOffscreen(): Promise<boolean> {
    const contexts = await browser.runtime.getContexts({
      contextTypes: [browser.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [browser.runtime.getURL(OFFSCREEN_PATH)],
    });
    return contexts.length > 0;
  }

  async function ensureOffscreen() {
    if (await hasOffscreen()) return;
    await browser.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: [browser.offscreen.Reason.USER_MEDIA],
      justification: 'Process captured tab audio (leveling, compression, limiting) and play it back.',
    });
  }

  const toOffscreen = (msg: OffscreenMessage) => browser.runtime.sendMessage(msg);

  const capture: Engine = {
    async start(tabId, settings) {
      await ensureOffscreen();
      const streamId = await browser.tabCapture.getMediaStreamId({ targetTabId: tabId });
      const res = await toOffscreen({ target: 'offscreen', type: 'start', tabId, streamId, settings });
      if (!res?.ok) throw new Error(res?.error ?? 'offscreen start failed');
    },
    async stop(tabId, was, last) {
      if (!(await hasOffscreen())) return;
      if (was) await toOffscreen({ target: 'offscreen', type: 'stop', tabId }).catch(() => {});
      if (last) await browser.offscreen.closeDocument();
    },
    async settings(tabId, settings) {
      if (await hasOffscreen()) await toOffscreen({ target: 'offscreen', type: 'settings', tabId, settings });
    },
    async meters(tabId) {
      return (await hasOffscreen()) ? toOffscreen({ target: 'offscreen', type: 'meters', tabId }) : null;
    },
  };

  // Every frame of the tab gets these; frames without a content script (or without media) just
  // don't answer, which is fine for everything but start. Safari can leave a message to a page
  // without a listener (open since before the extension was switched on) pending forever: give up.
  const toTab = (tabId: number, msg: InpageMessage) => within(browser.tabs.sendMessage(tabId, msg).catch(() => null), 2000, null);
  const inpage: Engine = {
    async start(tabId, settings) {
      const res = await toTab(tabId, { target: 'inpage', type: 'start', settings });
      if (!res?.ok) {
        throw new Error(
          import.meta.env.SAFARI
            ? "Can't reach this page. Reload it, and check Live Limiter is allowed on this website (Safari Settings > Extensions, or the puzzle icon in the address bar)."
            : "Can't process this page. Browser and add-on store pages can't be processed; for a page that was open before Live Limiter was installed, reload it.",
        );
      }
    },
    async stop(tabId, was) {
      pushed.delete(tabId);
      if (was) await toTab(tabId, { target: 'inpage', type: 'stop' });
      pushed.delete(tabId); // and anything that arrived meanwhile
    },
    async settings(tabId, settings) {
      await toTab(tabId, { target: 'inpage', type: 'settings', settings });
    },
    async meters(tabId) {
      // The answer itself when there is one (current), else the copy the page pushed for this or
      // the previous poll (the popup polls every 60 ms): never anything older.
      const answer = await within(toTab(tabId, { target: 'inpage', type: 'meters' }), 250, null);
      if (answer) return answer;
      const p = pushed.get(tabId);
      return p && Date.now() - p.at < 300 ? p.reply : null;
    },
  };
  /** the latest 'meters-push' per tab (Firefox/Safari) */
  const pushed = new Map<number, { at: number; reply: Partial<Meters> }>();
  function keepPushed(tabId: number | undefined, reply: Partial<Meters>) {
    if (tabId === undefined) return;
    const prev = pushed.get(tabId);
    // a frame with a working engine beats one that only has a notice to give
    if (prev && Date.now() - prev.at < 300 && typeof prev.reply.levelerDb === 'number' && typeof reply.levelerDb !== 'number') return;
    pushed.set(tabId, { at: Date.now(), reply });
  }

  const engine = INPAGE ? inpage : capture;

  // --- toolbar badge + tooltip ------------------------------------------------------------------
  // MV2 (Firefox, Safari) calls it browserAction. Safari lacks some of the badge calls, and some
  // of the ones it has return nothing instead of a promise: call them through quietly().
  const action = (): typeof browser.action => browser.action ?? (browser as any).browserAction;

  async function setBadge(tabId: number, st: TabState | null, s?: Settings) {
    const a = action();
    if (!st || !s) {
      await quietly(() => a.setBadgeText({ tabId, text: '' }));
      await quietly(() => a.setTitle({ tabId, title: 'Live Limiter' }));
      return;
    }
    const color = st.bypass ? '#868e96' : st.night ? '#5f3dc4' : '#e8590c';
    await quietly(() => a.setBadgeText({ tabId, text: st.bypass ? 'A/B' : 'ON' }));
    await quietly(() => a.setBadgeBackgroundColor?.({ tabId, color }));
    await quietly(() => a.setBadgeTextColor?.({ tabId, color: '#ffffff' }));
    const what = st.bypass ? 'bypassed (A/B)' : `${intensityLabel(s.intensity)} ${Math.round(s.intensity * 100)}%${st.night ? ', quiet hours' : ''}`;
    const where = st.site ? ` on ${st.site}` : '';
    const stale = st.stale ? ' (site changed, click to update)' : '';
    await quietly(() => a.setTitle({ tabId, title: `Live Limiter: ${what}${where}${stale}` }));
  }

  async function flashError(tabId: number, error: string) {
    const a = action();
    await quietly(() => a.setBadgeText({ tabId, text: '!' }));
    await quietly(() => a.setBadgeBackgroundColor?.({ tabId, color: '#c92a2a' }));
    await quietly(() => a.setTitle({ tabId, title: `Live Limiter: ${error}` }));
    setTimeout(() => void locked(async () => {
      if (!(await tabStates())[tabId]) await setBadge(tabId, null);
    }), 4000);
  }

  // --- start / stop -----------------------------------------------------------------------------
  async function start(tabId: number, site = '') {
    const night = await nightNow();
    const settings = await settingsFor(site, night, false);
    await engine.start(tabId, settings);
    const st: TabState = { site, night, bypass: false };
    const tabs: Record<string, TabState> = { ...(await tabStates()), [tabId]: st };
    await setTabStates(tabs);
    await syncActiveList(tabs);
    await setBadge(tabId, st, settings);
    await quietly(() => browser.alarms.create(NIGHT_ALARM, { periodInMinutes: 1 }));
  }

  async function stop(tabId: number) {
    const tabs = await tabStates();
    const was = !!tabs[tabId];
    delete tabs[tabId];
    const last = Object.keys(tabs).length === 0;
    await engine.stop(tabId, was, last);
    await setTabStates(tabs);
    await syncActiveList(tabs);
    await setBadge(tabId, null);
    if (last) await quietly(() => browser.alarms.clear(NIGHT_ALARM));
  }

  /**
   * Re-resolve a processed tab's profile: its site changed (it navigated: seen right away with the
   * optional "tabs" permission, else when the popup or shortcut is used there) or day/night
   * flipped. Pushes only if something changed, or always with `force` (its stored profile changed
   * underneath it). Passing a site means we know where the tab is, so it's no longer stale.
   */
  async function refresh(tabId: number, site?: string, force = false): Promise<TabState | null> {
    const tabs = await tabStates();
    const st = tabs[tabId];
    if (!st) return null;
    const next: TabState = { ...st, site: site ?? st.site, night: await nightNow() };
    if (site !== undefined) delete next.stale;
    if (!force && next.site === st.site && next.night === st.night && next.stale === st.stale) return st;
    tabs[tabId] = next;
    await setTabStates(tabs);
    const settings = await settingsFor(next.site, next.night, next.bypass);
    await engine.settings(tabId, settings);
    await setBadge(tabId, next, settings);
    return next;
  }

  async function status(tabId: number, site?: string): Promise<TabStatus> {
    const st = await refresh(tabId, site);
    const night = await getNight();
    const s = site ?? st?.site ?? '';
    const isNight = st?.night ?? inNight(night, new Date().getHours());
    const cmd = ((await quietly(() => browser.commands?.getAll())) ?? []).find((c) => c.name === COMMAND);
    return {
      active: !!st,
      settings: await settingsFor(s, isNight, st?.bypass ?? false),
      site: s,
      night,
      nightNow: isNight,
      shortcut: cmd?.shortcut ?? '',
    };
  }

  async function applySettings(tabId: number, site: string | undefined, settings: Settings) {
    const tabs = await tabStates();
    const st = tabs[tabId];
    const s = st?.site ?? site ?? '';
    const night = st?.night ?? (await nightNow());
    const store = saveProfile(await loadStore(), s, night, toProfile(settings));
    const saved: Record<string, unknown> = { sites: store.sites };
    if (night) saved.lastNight = store.lastNight;
    else saved.settings = store.last;
    await browser.storage.local.set(saved);
    if (!st) return;
    tabs[tabId] = { ...st, bypass: settings.bypass };
    await setTabStates(tabs);
    await engine.settings(tabId, settings);
    await setBadge(tabId, tabs[tabId]!, settings);
  }

  async function refreshAll(force = false) {
    for (const id of Object.keys(await tabStates())) await refresh(Number(id), undefined, force);
  }

  async function forget(site?: string) {
    const store = forgetSite(await loadStore(), site);
    if (site) await browser.storage.local.set({ sites: store.sites });
    else {
      await browser.storage.local.set({ sites: {} });
      await browser.storage.local.remove(['settings', 'lastNight']);
    }
    // tabs on a forgotten site fall back to the defaults right away
    await refreshAll(true);
  }

  // --- events -----------------------------------------------------------------------------------
  // A frame's media started playing (Firefox/Safari): is its tab switched on? Its site is followed
  // by tabs.onUpdated (the content script's host access lets us see the URL), so just answer.
  async function hello(tabId: number | undefined): Promise<HelloReply> {
    const st = tabId === undefined ? undefined : (await tabStates())[tabId];
    return st ? { active: true, settings: await settingsFor(st.site, st.night, st.bypass) } : { active: false };
  }

  browser.runtime.onMessage.addListener((msg: BgMessage | OffscreenEvent, sender, sendResponse) => {
    if (msg?.target !== 'background') return;
    const reply = (p: Promise<unknown>) => {
      p.then(
        // only *undefined* means "no payload"; null is a real answer (e.g. no meters yet)
        (v) => sendResponse(v === undefined ? { ok: true } : v),
        (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }),
      );
      return true;
    };
    switch (msg.type) {
      case 'status':
        return reply(locked(() => status(msg.tabId, msg.site)));
      case 'start':
        return reply(locked(() => start(msg.tabId, msg.site)).then(() => ({ ok: true })));
      case 'stop':
      case 'ended':
        return reply(locked(() => stop(msg.tabId)).then(() => ({ ok: true })));
      case 'settings':
        return reply(locked(() => applySettings(msg.tabId, msg.site, msg.settings)));
      case 'night':
        return reply(locked(() => browser.storage.local.set({ night: msg.night }).then(() => refreshAll())));
      case 'forget':
        return reply(locked(() => forget(msg.site)));
      case 'meters':
        return reply(engine.meters(msg.tabId));
      case 'hello':
        return reply(locked(() => hello(sender.tab?.id)));
      case 'meters-push':
        keepPushed(sender.tab?.id, msg.reply);
        return;
    }
  });

  // Keyboard shortcut: toggle the current tab without opening the popup. Running a command counts
  // as invoking the extension on that tab, so tabCapture (and activeTab, for the URL) are allowed.
  browser.commands?.onCommand.addListener((command, tab) => {
    if (command !== COMMAND || tab?.id === undefined) return;
    const tabId = tab.id;
    void locked(async () => {
      try {
        if ((await tabStates())[tabId]) await stop(tabId);
        else await start(tabId, siteKey(tab.url));
      } catch (e) {
        console.warn(`[live-limiter] shortcut on tab ${tabId}: ${String((e as Error)?.message ?? e)}`);
        await flashError(tabId, INPAGE ? "can't process this page (browser pages can't be; reload pages opened before installing)" : "can't process this tab (browser pages and some sites can't be captured)");
      }
    });
  });

  browser.alarms.onAlarm.addListener((a) => {
    if (a.name === NIGHT_ALARM) void locked(() => refreshAll());
  });

  // A processing tab went somewhere else: follow it to that site's profile. Without the optional
  // "tabs" permission the new URL is hidden after a cross-origin move, so mark it stale instead.
  browser.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (change.url === undefined && change.status !== 'complete') return;
    void locked(async () => {
      const tabs = await tabStates();
      const st = tabs[tabId];
      if (!st) return;
      // once stale, any readable URL is news (even one back on the old site)
      const nav = navUpdate(st.stale ? '' : st.site, change.url, tab.url, change.status);
      if (!nav) return;
      if ('site' in nav) {
        await refresh(tabId, nav.site);
        return;
      }
      if (st.stale) return;
      tabs[tabId] = { ...st, stale: true };
      await setTabStates(tabs);
      await setBadge(tabId, tabs[tabId]!, await settingsFor(st.site, st.night, st.bypass));
    });
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    void locked(() => stop(tabId));
  });
});
