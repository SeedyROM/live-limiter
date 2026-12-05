# Live Limiter

Late-night mastering for any browser tab. It makes dialogue audible and keeps explosions in check, with no constant volume riding.

```
tab audio ─ tabCapture ─▶ offscreen AudioContext ─▶ AudioWorklet ─▶ Rust/WASM chain ─▶ speakers
                                                                     │
  HPF 50 Hz → dialogue presence EQ → BS.1770 loudness leveler (gated, fast-cut)
  → 4-band LR4 compressor (120 Hz / 1 kHz / 5 kHz) → 5 ms lookahead true-peak limiter (−1 dBTP)
```

The band thresholds follow a typical film mix's spectrum, so plain dialogue gets about the same gain reduction in every band. It gets level control without a change in tone. Only the band that is actually spiking (a boom, a gunshot crack) gets pulled down on its own. The crossover is allpass-compensated (each band carries all three allpasses), so with no compression the bands sum back flat.

## Setup

```bash
nvm use            # Node 26
rustup target add wasm32-unknown-unknown
npm install
npm run build      # builds dsp.wasm, then the extension
```

To load it, open `chrome://extensions`, turn on Developer mode, click **Load unpacked**, and pick `dist/chrome-mv3`. It needs a Chromium browser (Chrome, Edge, Brave and others), because it relies on `tabCapture` and offscreen documents. Firefox and Safari have neither; [docs/firefox-feasibility.md](docs/firefox-feasibility.md) covers what a port would take.
Then open a video tab, click the toolbar icon and press the power button. Use **A/B** to compare against the untouched audio. The chain keeps running underneath, and the original is delayed by the same 245 samples, so switching is click-free and in sync and the meters keep moving. Power off/on is not a substitute: it restarts capture and resets the leveler.

## Settings, quiet hours, shortcut

- **Per site.** Settings are saved per hostname (`youtube.com`, `netflix.com`). A site you haven't tuned starts from whatever you used last. A/B is never saved: each start begins processed. The popup's footer shows which site the settings belong to. The **Options** page (link in the popup footer, or right-click the icon → Options) lists remembered sites, with a Forget button for each and a Forget all.
- **Quiet hours** (Options page). Between the hours you pick (default 10 PM–7 AM, off until you switch it on), each site switches to a separate quiet profile. It starts as that site's day sound at Wall of sound and 6 dB less output. Anything you change during quiet hours only touches the quiet profile. A processed tab switches over within a minute of the boundary, or right away when you change the schedule. The popup status reads "Quiet hours" while it's in effect. (Internally, and in storage, this is still called `night`.)
- **Shortcut.** Alt+Shift+L (⌥⇧L on a Mac) turns processing on or off for the current tab without opening the popup. Change it from the Options page or at `chrome://extensions/shortcuts`. If the page can't be captured (browser pages, the Web Store), the icon shows a red `!` for a few seconds.
- **Badge.** `ON` in orange while processing, purple during quiet hours, grey `A/B` while bypassed. Hover the icon for the preset and site.
- **Navigation.** When a processing tab goes to another site, the extension can only see where it went with the `tabs` permission. That permission is optional: it's requested only if you switch on **Follow sites as tabs navigate** in Options. With it on, the tab switches to the new site's profile as soon as it loads. Without it, a same-site navigation changes nothing, but after a cross-site one the tooltip adds "site changed, click to update" and the old profile stays until you open the popup or press the shortcut there.

Permissions are `tabCapture`, `offscreen`, `storage`, `activeTab` (only to read the hostname when you open the popup or press the shortcut) and `alarms` (the quiet-hours switch). `tabs` is optional and off unless you turn on following (see above). There are no host permissions or network access.

## Tests

```bash
npm test                 # Rust DSP unit tests + WASM/worklet tests + per-site/quiet-hours logic, in Node
npm run fetch-test-audio # downloads Tears of Steel (CC BY 3.0, Blender Foundation), makes the e2e video
npm run render -- test-audio/tos.wav out.wav --intensity 0.6   # offline render + report: loudness spread, tonal change per octave, gain reduction per band
npm run test:e2e         # real browser (Brave by default, CHROME_PATH to override), muted: plumbing only
npm run test:e2e:audible # same, but plays through your speakers and checks the actual signal
```

The muted e2e can't check the audio itself, because `--mute-audio` silences tabs *before* capture. Only the audible run proves sound reaches the output. Both runs also check the per-site save and the badge, and drive the Options page: switching quiet hours on and off flips the tab's profile, and Forget drops the site. They also navigate the processing tab: a same-origin move keeps its site, and a cross-origin one (127.0.0.1 → localhost) marks it stale until the popup is reopened. Following with the optional `tabs` permission needs Chrome's permission prompt, which Puppeteer can't click, so check that by hand. The shortcut can't be pressed from Puppeteer (synthetic keys don't reach browser accelerators), so check it by hand.

## Releasing

```bash
npm run zip              # dist/live-limiter-<version>-chrome.zip, upload this
npm run store-assets     # store/screenshot-1.png + promo-small.png (uses the audible e2e's popup screenshot)
npm run icons            # only after editing store/icon*.svg
```

The store listing copy, permission justifications and privacy policy are in [`store/`](store/listing.md) (Chrome, [Edge](store/listing-edge.md), [Firefox](store/listing-firefox.md)). The privacy policy has to be hosted somewhere public for the listing. Firefox review also needs the sources zip, which builds as described in [SOURCE_BUILD.md](SOURCE_BUILD.md).

## Output gain and the ceiling

Output runs from −30 to +12 dB. Below 0 dB it's a clean trim after the limiter. Above 0 dB the gain goes *into* the limiter, so the true-peak ceiling always holds and it can't clip. The ceiling defaults to −1 dBTP, which leaves headroom for resampling and lossy Bluetooth codecs. You can raise it to −0.1 dBTP for wired playback (double-click resets it). The cost of pushing it is more limiting, which you can watch on the Limiter meter. The dot next to it lights when the limiter is cutting more than 6 dB and stays lit for 1.5 s, so a brief hit doesn't just flicker. If it stays lit, turn Output down. The popup's Output bar shows short-term loudness (3 s, BS.1770 K-weighted) on a −40…0 dB scale, with a peak-hold tick and the ceiling line.

## Why the LUFS number drops while it sounds louder

Input and output LUFS are averages, and the loud scenes dominate them. The chain pulls the loud parts down (so the average falls) and brings quiet dialogue up (so what you actually listen to most of the time gets louder). The meter reports less energy overall, but the gap between whispers and explosions is smaller. On Tears of Steel at Movie, the p90–p10 short-term spread goes from 19.6 LU to about 3.6 LU.

## Latency

The DSP adds 245 samples (5.1 ms at 48 kHz). Tab capture routing adds roughly 20–40 ms on top. Audio arriving late is the direction people tolerate: lip-sync errors under about 45 ms are below the detection threshold. The video itself is never delayed.

## Firefox and Safari (test builds)

Firefox and Safari have no tab capture, so these builds process audio inside the page instead: a content script (`entrypoints/inpage.content.ts`) sends each `<video>`/`<audio>` through the same worklet and `dsp.wasm`. The popup, Options page, per-site settings, quiet hours and badge are the same. Differences from Chrome:

- **Access to all sites.** The content script runs on every page, so the install prompt asks for access to your data on all websites. It does nothing until media plays on a page, and it only processes tabs you switch on. The same access shows the tab's address, so sites are followed as a tab navigates (no Follow toggle in Options).
- **What it can't process.** DRM video (Netflix, Disney+, Prime Video, Apple TV+), media served from another site without CORS, and pages whose security policy blocks WebAssembly all play on unprocessed. The popup says which one it is. Audio a page makes with Web Audio, or never puts in the page, isn't reached. See [docs/firefox-feasibility.md](docs/firefox-feasibility.md).
- **Off after on** keeps a page's media routed straight to the speakers, unprocessed, until the page reloads (`createMediaElementSource` can't be undone).

### Firefox

```bash
npm run zip:firefox      # dist/live-limiter-<version>-firefox.zip (+ a sources zip for AMO review)
```

Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on…**, and pick the zip (or `dist/firefox-mv2/manifest.json` after `npm run build:firefox`). It stays installed until Firefox quits. A permanent install in release Firefox needs the add-on signed by AMO. Pages that were open before installing need a reload.

### Safari (macOS)

```bash
npm run build:safari     # dist/safari/Live Limiter.app (runs xcodebuild, ad-hoc signed)
```

1. Open `dist/safari/Live Limiter.app` once.
2. In Safari: **Settings → Advanced → Show features for web developers** (Safari 16: **Show Develop menu in menu bar**), then **Develop → Allow Unsigned Extensions**. This resets every time Safari quits.
3. **Settings → Extensions**: turn on Live Limiter, and allow it on all websites (or per site when asked).

After a rebuild, untick and re-tick Live Limiter in **Settings → Extensions**, then reload the page.

> **Only tested on Safari 16.5 (macOS 13.4), where it doesn't work on the sites that matter.** Most big video sites (YouTube, Twitch) stream through Media Source Extensions. Safari 16 connects those elements to Web Audio but keeps playing them the normal way and feeds the processor silence, with or without an extension. Only plain video and audio files get processed. After 3 seconds of silence from a playing element, the popup says so and the page plays unprocessed.
>
> The Safari build is left in so people on newer Safari versions can try it. If streamed video works for you there, please report back with your Safari and macOS versions.

The app is signed ad hoc, so it only runs on the Mac that built it. Distributing it needs an Apple developer account, a real signing identity and App Store review. The Xcode project is generated under `dist/safari-xcode` on every build; it isn't checked in.

### Tests

```bash
npm run test:e2e:firefox # real Firefox (FIREFOX_PATH to override), muted: start, meters, output trim, A/B,
                         # following a navigation, the cross-origin and CSP notices, stop keeps media playing
```

Safari has no automation for extensions, so check it by hand.

## License

[GNU Affero General Public License v3.0 or later](LICENSE).
