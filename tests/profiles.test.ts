// Per-site settings memory + night window. Node runs this .ts directly (type stripping, Node >= 23.6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, type NightSchedule } from '../utils/messages.ts';
import { MAX_SITES, forgetSite, inNight, navUpdate, resolveProfile, saveProfile, siteKey, toProfile, type ProfileStore } from '../utils/profiles.ts';

const empty: ProfileStore = { sites: {} };
const night = (fromHour: number, toHour: number, enabled = true): NightSchedule => ({ enabled, fromHour, toHour });

test('siteKey: hostname without www, nothing for non-web pages', () => {
  assert.equal(siteKey('https://www.youtube.com/watch?v=1'), 'youtube.com');
  assert.equal(siteKey('https://m.youtube.com/'), 'm.youtube.com');
  assert.equal(siteKey('http://127.0.0.1:8080/x'), '127.0.0.1');
  assert.equal(siteKey('chrome://extensions'), '');
  assert.equal(siteKey('file:///Users/x/movie.mp4'), '');
  assert.equal(siteKey(undefined), '');
  assert.equal(siteKey('not a url'), '');
});

test('inNight: plain and midnight-wrapping windows, disabled, empty', () => {
  assert.equal(inNight(night(22, 7), 23), true);
  assert.equal(inNight(night(22, 7), 3), true);
  assert.equal(inNight(night(22, 7), 7), false, 'end hour is exclusive');
  assert.equal(inNight(night(22, 7), 12), false);
  assert.equal(inNight(night(1, 5), 2), true);
  assert.equal(inNight(night(1, 5), 6), false);
  assert.equal(inNight(night(22, 7, false), 23), false);
  assert.equal(inNight(night(9, 9), 9), false, 'from == to is an empty window');
});

test('a site you never tuned starts from the last-used settings, then remembers its own', () => {
  let store = saveProfile(empty, 'netflix.com', false, toProfile({ intensity: 0.6, dialogDb: 4 }));
  assert.equal(resolveProfile(store, 'youtube.com', false).dialogDb, 4, 'new site inherits last used');
  store = saveProfile(store, 'youtube.com', false, toProfile({ intensity: 0.3 }));
  assert.equal(resolveProfile(store, 'youtube.com', false).intensity, 0.3);
  assert.equal(resolveProfile(store, 'netflix.com', false).intensity, 0.6, 'other site untouched');
  assert.equal(resolveProfile(empty, 'x.com', false).intensity, DEFAULT_SETTINGS.intensity);
});

test('quiet hours: separate per-site profile, starts at Wall of sound and 6 dB down from the day sound', () => {
  let store = saveProfile(empty, 'netflix.com', false, toProfile({ intensity: 0.5, dialogDb: 5 }));
  const first = resolveProfile(store, 'netflix.com', true);
  assert.equal(first.intensity, 1);
  assert.equal(first.outputDb, -6, 'quieter than the day profile');
  assert.equal(first.dialogDb, 5, 'keeps the day dialogue setting');
  store = saveProfile(store, 'netflix.com', true, { ...first, outputDb: -10 });
  assert.equal(resolveProfile(store, 'netflix.com', true).outputDb, -10);
  assert.equal(resolveProfile(store, 'netflix.com', false).outputDb, 0, 'night tweaks never change the day profile');
  assert.equal(resolveProfile(store, 'netflix.com', false).intensity, 0.5);
});

test('bypass (A/B) is never stored', () => {
  const p = toProfile({ ...DEFAULT_SETTINGS, bypass: true });
  assert.equal('bypass' in p, false);
});

test('pages without a hostname share the last-used settings', () => {
  const store = saveProfile(empty, '', false, toProfile({ intensity: 0.9 }));
  assert.deepEqual(Object.keys(store.sites), []);
  assert.equal(resolveProfile(store, '', false).intensity, 0.9);
});

test('storage is bounded: the least recently saved sites are forgotten', () => {
  let store = empty;
  for (let i = 0; i < MAX_SITES + 10; i++) store = saveProfile(store, `s${i}.com`, false, toProfile({}));
  store = saveProfile(store, 's5.com', false, toProfile({ intensity: 0.4 })); // touch an old one
  const keys = Object.keys(store.sites);
  assert.equal(keys.length, MAX_SITES);
  assert.ok(!keys.includes('s0.com'));
  assert.ok(keys.includes('s5.com'), 'recently saved survives');
  assert.equal(keys.at(-1), 's5.com');
});

test('quiet hours never push output below the slider minimum', () => {
  const store = saveProfile(empty, 'a.com', false, toProfile({ outputDb: -28 }));
  assert.equal(resolveProfile(store, 'a.com', true).outputDb, -30);
});

test('forgetSite drops both profiles for one site, or everything', () => {
  let store = saveProfile(empty, 'a.com', false, toProfile({ intensity: 0.3 }));
  store = saveProfile(store, 'a.com', true, toProfile({ intensity: 1 }));
  store = saveProfile(store, 'b.com', false, toProfile({ intensity: 0.9 }));
  assert.deepEqual(Object.keys(forgetSite(store, 'a.com').sites), ['b.com']);
  assert.equal(forgetSite(store, 'a.com').last?.intensity, 0.9, 'fallback kept when forgetting one site');
  const all = forgetSite(store);
  assert.deepEqual(all.sites, {});
  assert.equal(all.last, undefined, 'forget all also resets the fallback');
});

test('navUpdate: switch on a known new site, stale when the URL is hidden, ignore the rest', () => {
  assert.deepEqual(navUpdate('youtube.com', 'https://www.twitch.tv/x'), { site: 'twitch.tv' });
  assert.equal(navUpdate('youtube.com', 'https://www.youtube.com/watch?v=2'), null, 'same site, www stripped');
  assert.equal(navUpdate('youtube.com', undefined, 'https://youtube.com/feed', 'complete'), null, 'same origin, activeTab still holds');
  assert.deepEqual(navUpdate('youtube.com', undefined, 'https://vimeo.com/1', 'complete'), { site: 'vimeo.com' });
  assert.deepEqual(navUpdate('youtube.com', undefined, undefined, 'complete'), { stale: true }, 'cross-origin without "tabs"');
  assert.equal(navUpdate('youtube.com', undefined, undefined, 'loading'), null, 'wait for the load to finish');
  assert.equal(navUpdate('youtube.com', undefined, 'https://vimeo.com/1', 'loading'), null);
  assert.equal(navUpdate('youtube.com'), null, 'title/audible/etc. changes');
});
