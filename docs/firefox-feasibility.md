# Can Live Limiter work in Firefox?

> **Update (same day):** the in-page engine is now on `main` as test builds for Firefox and Safari
> (`entrypoints/inpage.content.ts`, driven by the existing popup through the background). Install
> steps are in the [README](../README.md#firefox-and-safari-test-builds). The spike notes below are
> kept as written. The recommendation is still open: those builds are for trying it, not a store
> release.

Feasibility spike, 2026-11-22. The spike code is not in this repository
(`entrypoints/ff-spike.content.ts`, `tests/ff-spike.mjs`, `tests/ff-spike-sites.mjs`,
`tests/cenc.mjs`). Nothing here ships.

**Short answer:** yes for ordinary web video. YouTube and Twitch were processed live, in automated
runs. It is likely no for DRM streaming (Netflix, Spotify, Prime Video, Disney+): the extension has
to stay away from that media, and whether Widevine audio is even readable is still to be checked by
hand. Sites whose CSP forbids WebAssembly need extra work. Recommendation at the bottom.

## Why the Chrome design doesn't port

The Chrome build captures the whole tab: `chrome.tabCapture` hands the service worker a stream, and
an offscreen document runs the AudioWorklet. Firefox has neither `tabCapture` nor offscreen
documents, and its `getDisplayMedia` returns no tab audio. That leaves one route: process the
audio **inside the page** from a content script.

## What the spike does

A Firefox-only content script (`<all_urls>`, `all_frames`, `document_start`) does this in every frame:

1. finds `<video>`/`<audio>` elements, both existing ones and ones a `MutationObserver` sees added,
   and waits for them to start `playing`;
2. **skips media that Web Audio could only hear as silence** (see the guards below);
3. creates one `AudioContext` per frame, loads the existing `public/worklet.js` and fetches
   `public/dsp.wasm` (both made web-accessible for Firefox only);
4. routes `createMediaElementSource(el)` → the same `live-limiter` AudioWorkletNode (default
   profile) → `destination`;
5. publishes the worklet's meters (and `data-ll-skipped` reasons) on `<html data-ll-*>` and with `window.postMessage`, so the harness
   can read them. A real build must not do this, because it tells every page the extension is there.

An element can't be taken back out of Web Audio once it is routed, so the script **routes nothing
until the worklet has reported `ready`**. If the DSP can't start, the page keeps playing,
unprocessed, instead of going silent. Case 8 below shows this guard working.

**Guards.** For the same reason, an element is left alone (counted in `data-ll-skipped`) when:

- `eme`: it has `mediaKeys` or has fired `encrypted`;
- `cross-origin-no-cors`: its `currentSrc` is on another origin and it has no `crossorigin`
  attribute. `blob:`/`data:` sources, same-origin URLs and `srcObject` streams are hooked.

The check runs on each `playing`, so an element that switches source is checked again. Adding
`?ll-noguard` to a page URL turns the guards off, which shows what they prevent (cases 2n and 9n).
### Firefox-specific gotcha found on the first run

Firefox content scripts run in an Xray sandbox. A `processorOptions` object built there can't be
structured-cloned into the page-owned `AudioWorkletNode`, so every case failed with
`DataCloneError: The object could not be cloned`. Wrapping the options in
`cloneInto({ wasm, params }, window)` fixes it. Safari and Chrome have no `cloneInto`, so a
cross-browser build needs `typeof cloneInto` feature detection.

## Case matrix

Firefox 160.0.1 (macOS), headless, driven by puppeteer-core 25.18 over WebDriver BiDi. The
extension was installed as a temporary add-on with `browser.installExtension`. There are two
origins: A = `http://127.0.0.1:<a>` (the "site") and B = `http://localhost:<b>` (a "CDN"). The media
is a 60 s Tears of Steel clip (VP8 + Opus WebM). Output is silenced with `media.volume_scale = 0`,
which acts after Web Audio, so the meters still see the real signal. "Signal" means the worklet's
input peak rose above −60 dBFS within 6 s. Cases 9/9n play the clip's audio as AAC in fragmented
MP4, CENC-encrypted by `tests/cenc.mjs` with a public ClearKey test key, through MSE.

| # | case | media plays | hooked | skipped | meter msgs | ctx | peak in / out (dBFS) | signal | notes |
|---|---|---|---|---|---|---|---|---|---|
| 1 | same-origin `<video>` | yes | 1 | | 126 | running | +1.5 / −1.1 | **yes** | |
| 2 | cross-origin `<video>`, no CORS | yes | 0 | `cross-origin-no-cors` | — | — | — | no | guard: left alone, **stays audible**, unprocessed |
| 2n | same, guard off | yes (clock runs) | 1 | | **0** | running | — | no | **page audio lost**, see below |
| 3 | cross-origin, CORS + `crossorigin` | yes | 1 | | 128 | running | +1.5 / −1.0 | **yes** | |
| 4 | MSE `blob:` source | yes | 1 | | 127 | running | +1.5 / −1.0 | **yes** | YouTube/Twitch-style playback |
| 5 | `<video>` in a cross-origin iframe | yes | 1 (in iframe) | | 128 | running | +1.5 / −2.4 | **yes** | `all_frames` runs a second engine inside the iframe |
| 6 | `new Audio()`, never in the DOM | yes | — | | — | — | — | no | not seen; plays unprocessed |
| 7 | page-generated Web Audio | yes | — | | — | — | — | no | not seen; plays unprocessed |
| 8 | CSP `default-src 'self'` | yes | 0 | | 0 | closed | — | no | WASM compile blocked, guard held, plays unprocessed |
| 8b | CSP `default-src 'self' 'wasm-unsafe-eval'` | yes | 1 | | 126 | running | +1.5 / −2.4 | **yes** | control for case 8 |
| 9 | EME (ClearKey) `<audio>` over MSE | yes | 0 | `eme` | — | — | — | no | guard: left alone, plays unprocessed |
| 9n | same, guard off | yes | 1 | | 120 | running | +3.5 / −1.1 | **yes** | ClearKey audio *is* readable, see below |

Other measurements:

- **Ceiling held.** Input peaked at +1.5 dBFS (Opus overshoot), and output stayed at or below
  −1.0 dBFS with the −1 dBTP default.
- **Latency:** the DSP adds 226 samples at 44.1 kHz (5.1 ms), and `outputLatency` is about 9 ms. That
  is about 14 ms, well inside lip-sync tolerance.
- **No user gesture in the test.** The harness allows autoplay through prefs. A real user's click
  on Play gives the page activation, and the script resumes the context on `play`, `pointerdown`
  and `keydown`.

### Reading the bad cases

- **Case 2n (unguarded case 2) is harmful, not just a miss.** Per the Web Audio spec, a cross-origin
  media element without CORS feeds silence into Web Audio. Firefox delivered no input to the worklet
  at all, so there were no meter messages. Because the element is now routed through Web Audio,
  **the user hears nothing**. The guard (case 2) prevents this by skipping elements with no
  `crossOrigin` attribute and a `currentSrc` from another origin. A same-origin URL that redirects
  to another origin still slips through. A shipping build would add a runtime check, such as no
  worklet input for N seconds while the element plays, but it can only report the problem: the
  element can't be un-routed, and only a reload restores its audio.
- **Case 8 is about the WebAssembly compile, not the module load.** Firefox loaded the
  `moz-extension://` worklet module despite `default-src 'self'`. The page CSP still applies to
  `WebAssembly.Module()` inside the page's AudioWorkletGlobalScope, so the processor's constructor
  threw. Adding `'wasm-unsafe-eval'` (8b) makes it work. To cover strict-CSP sites, the DSP would
  need a no-WASM build:
  - `wasm2js` of `dsp.wasm` failed with both installed binaryen versions (93 and 116) on
    `memory.copy`. A newer binaryen with `--llvm-memory-copy-fill-lowering`, or a Rust build without
    bulk-memory, might get past that.
  - The CPU cost of a JS DSP is unmeasured.

- **Case 9n: ClearKey can't stand in for Widevine.** Firefox hands ClearKey-decrypted audio to Web
  Audio like any other audio, so the guard (case 9) is, for ClearKey, more cautious than it needs to
  be. That was a surprise; it was expected to go silent. Gecko marks media as restricted content
  when it has keys, so Widevine audio is still expected to reach Web Audio as silence, but nothing
  here proves it. Headless test Firefox has no Widevine CDM, so that needs a hand check (below).
  Until then the guard stays: skipping a readable element costs only processing, while hooking an
  unreadable one costs the user the sound.
  - Side finding: ffmpeg 7.1's fragmented `-encryption_scheme cenc-aes-ctr` output is unusable. It
    writes empty `senc`/`saio`/`saiz` boxes into `moov` and none into the fragments, and Firefox MSE
    rejects it. `tests/cenc.mjs` (about 100 lines) packages ffmpeg's clear output instead.

## Real sites

`tests/ff-spike-sites.mjs` runs headless Firefox 160 with the add-on installed, muted the same way.
It opens a YouTube watch page (Tears of Steel) and whichever Twitch channel tops the live directory,
lets each autoplay for about 20 s, and then reads `data-ll-*` in the frame that holds the playing
`<video>`. It also records the page's CSP header. YouTube passed on both runs, and Twitch on both
runs that got past the directory page (the first run gave up on its navigation timeout). This is the
last run:

| site | video src | playback advancing | hooked | meter msgs | peak in / out (dBFS) | signal | page CSP vs WebAssembly |
|---|---|---|---|---|---|---|---|
| YouTube watch page | `blob:` (MSE) | yes | 1 | 336 | −2.6 / −1.0 | **yes** | allowed (`script-src` has `'unsafe-eval'`) |
| Twitch, live channel | `blob:` (MSE) | yes | 1 | 987 | −13.3 / −1.0 | **yes** | no CSP header |

- Both run in the top frame, so no iframe hop is needed. Neither tripped a guard, and neither showed
  an error.
- The ceiling held at −1.0 dBFS on both.
- On an earlier Twitch run with a quieter stretch, the leveler lifted a −17.5 dBFS peak to −6.4, which
  is the intended late-night behaviour.
- Not covered:
  - The run can't tell a pre-roll ad from the film.
  - It didn't test SPA navigation to the next video, Twitch VODs, or the sites' own volume sliders.
  - It doesn't listen: "signal" means the worklet saw audio and its output was non-silent, not that
    it sounded right.
- Twitch's pages never reached DOMContentLoaded within 30 s over BiDi, but they worked anyway, so the
  script carries on after a navigation timeout.

## Known gaps (inherent to processing inside the page)

| gap | effect | fixable? |
|---|---|---|
| **DRM / EME media** (Netflix, Spotify, Prime Video, Disney+, Apple TV+) | Expected: Web Audio gets silence for Widevine media, so a hooked element **goes silent** (as in case 2n). Not testable headless (no CDM). ClearKey turned out to be readable (case 9n), so this is to confirm by hand. | No. The `eme` guard leaves such elements alone (case 9): they play unprocessed. |
| Audio outside the DOM (`new Audio()` / `document.createElement('audio')` never attached), case 6 | plays unprocessed | Partly: patch `HTMLMediaElement.prototype.play` in the page world (`exportFunction`). Brittle. |
| Page-generated Web Audio (games, some players, Web Audio–based music apps), case 7 | plays unprocessed | Partly: wrap `AudioContext.prototype.destination` / `connect` in the page world. Brittle, and visible to the page. |
| Strict page CSP without `'wasm-unsafe-eval'`, case 8 | plays unprocessed | With a JS build of the DSP (above) |
| Cross-origin media without CORS, case 2 | **silences** the element if hooked (2n) | Guarded (case 2), except same-origin URLs that redirect cross-origin |
| Media in closed shadow roots | not seen by `querySelectorAll`/`MutationObserver` | Partly |
| Several players on one page | summed into one chain per frame (one leveler for the whole frame) | Fine for the use case |
| Tab-level features (badge, the per-tab A/B and meters in the popup, quiet hours) | not ported; would need content-script ↔ background messaging | Yes, ordinary work |

Chrome's tab capture has none of these gaps: it sees whatever the tab outputs, DRM included.
**A Firefox build would always be a subset.**

## Permission and privacy cost

- **`<all_urls>` content script.** Firefox shows "Access your data for all websites" at install.
  That is a big step down from the Chrome build's narrow `activeTab` + `tabCapture`, and it conflicts
  with the README's "nothing is read in the background" promise. The script also runs in every frame
  of every page; it is idle until media plays, but it is still loaded.
- **AMO review.** Broad host permissions plus a WebAssembly binary mean the source code and build
  instructions for `dsp.wasm` have to be submitted (Rust toolchain, `scripts/build-wasm.mjs`).
  Expect manual review and slower updates than the Chrome Web Store. Check the current AMO policy
  before submitting.
- **Page-visible footprint.** Pages can observe processing. Their own
  `HTMLMediaElement`/`AudioContext` objects behave differently, and `web_accessible_resources` are
  fetchable. Firefox randomises the `moz-extension://` UUID per install, which limits
  fingerprinting. The spike's `data-ll-*` attributes and `postMessage` must go.
- **A cheaper permission design to evaluate:** `activeTab` + `scripting.executeScript` on a toolbar
  click, injecting the same engine on demand instead of declaring `<all_urls>`.
  - Gains: no broad install warning, and it matches the Chrome model ("click to process this tab").
  - Costs: `activeTab` covers the top frame's origin only, so cross-origin embedded players (case 5)
    would need optional host permissions per site. It also has to be re-applied after every
    navigation, and "always on for this site" also needs a per-site optional permission.

## Safari

Safari Web Extensions have the same constraint as Firefox: no tab capture. So Safari needs **the same
content-script design**, plus:

- an Xcode macOS (and optionally iOS) app wrapper (`xcrun safari-web-extension-converter`), an
  Apple Developer account, and App Store distribution and review;
- **no `cloneInto`.** Safari content scripts are isolated worlds, like Chrome's, so the plain
  object should clone;
- FairPlay DRM (Apple TV+, Netflix in Safari) goes silent, the same as Widevine in Firefox;
- stricter autoplay/`AudioContext` activation rules, to verify by hand.

Not attempted here: no Xcode project was generated and `xcodebuild` was not run.

**Later, by hand in Safari 16.5 (macOS 13.4):** a plain `<video>` file works end to end (level, worklet,
`dsp.wasm`, parameters). Streamed video does not: with a fragmented MP4 played through Media Source
Extensions on a test page with no extension, `createMediaElementSource` succeeds, the video stays
audible, and the graph receives digital silence. YouTube and Twitch behave the same way under the
extension, so in Safari 16 they play unprocessed and the popup says why. Newer Safari is untested.

## Try it by hand

```bash
npm run build:wasm && npx wxt build -b firefox
```

1. Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on…**, and pick
   `dist/firefox-mv2/manifest.json`.
2. Open a site, press play, open the page's console, and run `document.documentElement.dataset`.
   - `llHooked` ≥ 1 and `llMaxIn` well above −120 means it's processing.
   - `llSkipped` says which elements a guard left alone, and why.
   - `llError` explains a failure.
   - For a player inside an iframe, switch the console's frame picker to that iframe.
3. To see what a guard prevents, add `?ll-noguard` (or `&ll-noguard`) to the page URL. **The site
   may then go silent; reload without it to undo.**

| site | expectation | check |
|---|---|---|
| YouTube | works (automated run above) | what the run doesn't cover: SPA navigation to the next video still hooked; ads; the page's volume slider still works |
| Twitch | works live (automated run above) | VODs and clips |
| Netflix | guard: `llSkipped` `{"eme":1}`, plays unprocessed | **with `?ll-noguard`: silent?** That is the open Widevine question |
| Spotify (web player) | same as Netflix | same as Netflix |
| optional: Vimeo, SoundCloud, X/Twitter video, BBC iPlayer, Prime Video | mixed: CORS CDNs, EME | note anything that goes silent |

## Recommendation

**Still a no-go on a Firefox build that claims parity with Chrome. The condition for a smaller
"Firefox edition" for non-DRM web video is now met: YouTube and Twitch process correctly, and the
guards keep unreadable media audible instead of silencing it.**

- The engine ports cleanly. The same worklet and `dsp.wasm` run unmodified in Firefox, on the local
  cases and on YouTube and Twitch, with latency and ceiling as in Chrome.
- The product is "late-night mastering for movies", though, and the services people watch movies on
  at night are mostly DRM. In Firefox those can at best be left alone; only the Widevine hand check
  below could change that. On top of that come:
  - the `<all_urls>` warning, or the per-site permission dance of the `activeTab` design;
  - the CSP/WASM fallback work;
  - AMO source review.

  That is a lot of permanent cost for a subset.

If you go ahead, this is the order that de-risks it:

1. ~~EME and no-CORS guards~~: done (cases 2, 2n, 9, 9n).
2. ~~YouTube and Twitch check~~: automated and passing. Still by hand: SPA navigation, ads, VODs.
3. **Netflix (or Spotify) by hand with `?ll-noguard`.** If its audio turns out readable, as
   ClearKey's is, the DRM objection weakens a lot. If it goes silent, the guard is confirmed as
   required.
4. The `activeTab` + on-demand injection permission model.
5. A messaging layer so the existing popup can drive the content script.
6. Optionally, a JS DSP fallback for strict-CSP sites.

Safari would follow the same route, plus the Xcode wrapper and App Store overhead.
