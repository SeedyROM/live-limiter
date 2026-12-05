import { defineConfig } from 'wxt';

export default defineConfig({
  // Not a dot-folder, so the macOS file picker in "Load unpacked" can see it.
  outDir: 'dist',
  // `wxt zip -b firefox` also makes a sources zip for AMO review: leave out downloaded test media,
  // build output (including dsp.wasm, which the build regenerates) and store art. Dot-files are
  // skipped unless listed, and the reviewer's build needs these to match ours (SOURCE_BUILD.md).
  zip: {
    includeSources: ['**/*', 'dsp/.cargo/config.toml', '.nvmrc'],
    excludeSources: ['test-audio/**', 'dsp/target/**', 'public/dsp.wasm', 'store/**', 'safari/**'],
  },
  manifest: ({ browser }) => {
    const chromium = browser !== 'firefox' && browser !== 'safari';
    return {
      name: 'Live Limiter',
      description: 'Late-night mastering for any tab: loudness leveling, multiband compression and a true-peak limiter.',
      // Chromium: activeTab reads the current tab's hostname (for per-site settings) when you open
      // the popup or press the shortcut. No host permissions and no "tabs" at install: nothing is
      // read in the background unless you switch on "Follow sites as tabs navigate" in Options,
      // which asks for "tabs" so a processing tab's new site can be seen as it navigates.
      //
      // Firefox and Safari have no tabCapture or offscreen documents: a content script on every
      // page (entrypoints/inpage.content.ts) does the processing, which means access to all sites.
      // The <all_urls> host permission (same install warning as the content script) is what lets the
      // add-on read the tab's address: per-site settings, and following sites without "tabs".
      permissions: chromium ? ['tabCapture', 'offscreen', 'storage', 'activeTab', 'alarms'] : ['storage', 'alarms', '<all_urls>'],
      ...(chromium && {
        optional_permissions: ['tabs'],
        // runtime.getContexts (used to find the offscreen document)
        minimum_chrome_version: '116',
      }),
      action: { default_title: 'Live Limiter' },
      commands: {
        'toggle-processing': {
          suggested_key: { default: 'Alt+Shift+L' },
          description: 'Turn processing on or off for the current tab',
        },
      },
      // The offscreen document's AudioWorklet instantiates the Rust DSP core as WebAssembly.
      // (Firefox/Safari: that happens in the web page, under the page's own policy.)
      ...(chromium && {
        content_security_policy: {
          extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
        },
      }),
      // Firefox/Safari: the AudioWorklet module and the DSP are loaded by the page's own document.
      web_accessible_resources: chromium ? [] : [{ resources: ['worklet.js', 'dsp.wasm'], matches: ['<all_urls>'] }],
      ...(browser === 'firefox' && {
        browser_specific_settings: {
          gecko: {
            // Permanent once uploaded to AMO.
            id: 'live-limiter@seedyrom',
            // storage.session in MV2 background pages
            strict_min_version: '115.0',
            data_collection_permissions: { required: ['none'] },
          },
        },
      }),
    };
  },
});
