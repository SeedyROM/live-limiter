# Firefox Add-ons (AMO) listing

Upload `dist/live-limiter-<version>-firefox.zip`. When asked for source code, upload
`dist/live-limiter-<version>-sources.zip`.

## Name
Live Limiter

## Summary (250 characters max)
Late-night audio for web video: hear the dialogue without explosions waking the house. Real-time leveling and limiting, all on your computer. Doesn't work on DRM services such as Netflix.

## Category
Photos, Music & Videos

## Description

Movies and shows are mixed for theaters. At home that means turning the volume up to hear people talk, then diving for the remote when something explodes. Live Limiter fixes that for video and audio playing in a web page.

Click the icon, press power, and the page's audio runs through a mastering chain:

• A loudness leveler (ITU BS.1770) brings quiet dialogue up and loud scenes down
• A 4-band compressor tames booms and gunshot cracks without making voices thin
• A true-peak limiter makes sure nothing goes past the ceiling you set

Pick Light, Movie or Wall of sound, or anything in between. Settings are remembered per site, quiet hours switch to a quieter profile at night, A/B compares with the original, and Alt+Shift+L turns it on or off.

What it can't process in Firefox:

• DRM-protected video (Netflix, Disney+, Prime Video, Apple TV+, Spotify)
• Media served from another site that doesn't allow it
• Pages whose security policy blocks WebAssembly
• Sound a page generates itself, such as most games

Those play normally, unprocessed. Reload pages that were already open when you installed. After you turn it off, the page's audio is passed through untouched until you reload.

Everything runs on your computer. No audio is recorded or sent anywhere.

## Why it asks for access to all websites
Firefox has no way to capture a tab's audio, so the processing has to happen inside the page. The script waits until media plays and only processes tabs you switch on.

## Privacy policy
Paste the text of [PRIVACY.md](PRIVACY.md).

## Notes to reviewer
- Source: see SOURCE_BUILD.md in the sources zip. `dsp.wasm` is compiled from the Rust in `dsp/core`.
- `<all_urls>`: audio is processed in the page by `entrypoints/inpage.content.ts`.
- `worklet.js` and `dsp.wasm` are web-accessible because the page's AudioContext loads them.
- No data collection and no remote code. The only fetches are of the add-on's own two files.
- To test: open a page with a non-DRM video, press play, click the toolbar icon and press power. The meters move while audio is processed.
