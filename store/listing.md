# Chrome Web Store listing

Brave users install from the Chrome Web Store. Edge and Firefox: [listing-edge.md](listing-edge.md), [listing-firefox.md](listing-firefox.md).

Paste-ready copy for the developer dashboard. Images are in this folder (`npm run store-assets` rebuilds them).

## Name
Live Limiter

## Summary (132 characters max)
Late-night audio for any tab: hear every line of dialogue without explosions waking the house. Real-time leveling and limiting.

## Category
Accessibility (alternative: Tools)

## Description

Movies and shows are mixed for theaters. At home that means turning the volume up to hear people talk, then diving for the remote when something explodes. Live Limiter fixes that for any tab: Netflix, YouTube, Prime Video, Twitch, anything that plays in the browser.

Click the icon, press power, and the tab's audio runs through a mastering chain:

• A loudness leveler (ITU BS.1770) brings quiet dialogue up and loud scenes down
• A 4-band compressor tames booms and gunshot cracks without making voices thin
• A true-peak limiter makes sure nothing goes past the ceiling you set

Pick Light, Movie or Wall of sound, or anything in between. Dialogue boost adds clarity. Output sets the final level, and the Limiter light tells you when you've pushed it too far.

Small things that matter:
• Settings are remembered per site
• Quiet hours: between the hours you choose, each site switches to its own quieter profile (Wall of sound, 6 dB down)
• A/B button to compare with the original, in sync and click-free
• Alt+Shift+L turns it on or off without opening the popup
• Live meters for loudness, each band and the limiter

Everything runs on your computer. The DSP is written in Rust and compiled to WebAssembly, and it adds about 5 ms of delay. No audio is recorded or sent anywhere, and the extension makes no network requests.

## Single purpose
Process the audio of a browser tab so dialogue and loud effects play at a comfortable, even volume.

## Permission justifications
- **tabCapture**: Captures the audio of the tab the user turns the extension on for, so it can be processed and played back.
- **offscreen**: Manifest V3 service workers can't run an AudioContext. Processing happens in an offscreen document with the USER_MEDIA reason.
- **storage**: Saves the user's settings, per site, in local storage.
- **activeTab**: Reads the current tab's hostname when the user opens the popup or presses the shortcut, so settings are remembered per site.
- **tabs** (optional, requested only when the user turns on "Follow sites as tabs navigate" in Options): Reads the new hostname when a tab that's being processed navigates to another site, so it switches to that site's saved settings without the user reopening the popup. Only processed tabs are looked at; nothing is stored beyond the per-site settings, and nothing is transmitted.
- **alarms**: While a tab is being processed, checks once a minute whether the user's quiet-hours window has started or ended, so the profile can switch.

## Remote code
No. All code, including the WebAssembly DSP module, ships in the package.

## Data usage
Collects no user data. (Tick nothing; certify the three disclosures.)

## Privacy policy URL
Host `store/PRIVACY.md` (for example as a GitHub Pages page or gist) and paste its URL.

## Images
- `icon-128.png` (store icon, from `public/icon/128.png`)
- `screenshot-1.png` 1280×800 (popup)
- `screenshot-2.png` 1280×800 (quiet hours on the Options page)
- `promo-small.png` 440×280
