// Per-site settings memory. Pure functions over a plain object, so they're testable in Node.
//
// Storage (browser.storage.local):
//   sites:     { [site | 'night:' + site]: Profile }
//   settings:  last day profile used anywhere (the starting point for a site you haven't tuned)
//   lastNight: same, for night
//   night:     NightSchedule (user-facing name: "Quiet hours")
// Quiet-hours profiles are separate, so tweaking at 1 am never changes how the site sounds at noon.
// A site's first quiet-hours profile is its day sound at Wall of sound and 6 dB lower output:
// flatter *and* quieter, so switching it on is something you can actually hear.

import { DEFAULT_SETTINGS, type NightSchedule, type Profile, type Settings } from './messages.ts';

export interface ProfileStore {
  sites: Record<string, Profile>;
  last?: Partial<Profile>;
  lastNight?: Partial<Profile>;
}

export const NIGHT_INTENSITY = 1;
export const NIGHT_OUTPUT_DB = -6;
const MIN_OUTPUT_DB = -30;
/** Oldest sites are forgotten past this, so storage can't grow without bound. */
export const MAX_SITES = 500;

/** 'https://www.youtube.com/watch?v=x' -> 'youtube.com'; '' for non-web pages. */
export function siteKey(url: string | undefined): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Is `hour` (0-23) inside the window? Wraps midnight; from == to means an empty window. */
export function inNight(n: NightSchedule, hour: number): boolean {
  if (!n.enabled || n.fromHour === n.toHour) return false;
  return n.fromHour < n.toHour ? hour >= n.fromHour && hour < n.toHour : hour >= n.fromHour || hour < n.toHour;
}

export function toProfile(s: Partial<Settings> | undefined): Profile {
  const { bypass: _, ...p } = { ...DEFAULT_SETTINGS, ...s };
  return p;
}

const key = (site: string, night: boolean) => (night ? `night:${site}` : site);

export function resolveProfile(store: ProfileStore, site: string, night: boolean): Profile {
  const day = toProfile((site && store.sites[site]) || store.last);
  if (!night) return day;
  const saved = (site && store.sites[key(site, true)]) || undefined;
  if (saved) return toProfile(saved);
  // first quiet hours on this site: its day sound, squashed harder and turned down
  return { ...day, intensity: NIGHT_INTENSITY, outputDb: Math.max(MIN_OUTPUT_DB, day.outputDb + NIGHT_OUTPUT_DB) };
}

/** Returns a new store with `profile` saved for the site (and as the last-used fallback). */
export function saveProfile(store: ProfileStore, site: string, night: boolean, profile: Profile): ProfileStore {
  const sites = { ...store.sites };
  if (site) {
    const k = key(site, night);
    delete sites[k]; // re-insert so key order is least- to most-recently saved
    sites[k] = profile;
    const keys = Object.keys(sites);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_SITES))) delete sites[old];
  }
  return night ? { ...store, sites, lastNight: profile } : { ...store, sites, last: profile };
}

/** Returns a new store without the site's day and quiet-hours profiles ('' or undefined: forget everything). */
export function forgetSite(store: ProfileStore, site?: string): ProfileStore {
  if (!site) return { sites: {} };
  const sites = { ...store.sites };
  delete sites[key(site, false)];
  delete sites[key(site, true)];
  return { ...store, sites };
}

export function intensityLabel(v: number) {
  if (v < 0.45) return 'Light';
  if (v < 0.8) return 'Movie';
  return 'Wall';
}

export type NavUpdate = { site: string } | { stale: true } | null;

/**
 * A processed tab changed (tabs.onUpdated): did it move to another site?
 *  - `changeUrl` only arrives with the optional "tabs" permission (or activeTab for that origin):
 *    switch to its site.
 *  - Without it, `tabUrl` is still readable while the popup's activeTab grant holds, which Chrome
 *    keeps across same-origin navigations only. So a finished load with no readable URL means it
 *    went somewhere else: the profile is stale until the popup or shortcut tells us where.
 */
export function navUpdate(prevSite: string, changeUrl?: string, tabUrl?: string, status?: string): NavUpdate {
  const url = changeUrl ?? (status === 'complete' ? tabUrl : undefined);
  if (url) {
    const site = siteKey(url);
    return site === prevSite ? null : { site };
  }
  return status === 'complete' ? { stale: true } : null;
}
