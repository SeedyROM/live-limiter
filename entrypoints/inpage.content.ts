// Firefox and Safari engine: process the page's own media from inside the page.
//
// Those browsers have no tabCapture and no offscreen documents, so the Chromium design (capture
// the tab, process it in an offscreen AudioContext) can't work there. Instead, in every frame of a
// tab that's switched on: <video>/<audio> -> createMediaElementSource -> AudioWorkletNode (the same
// public/worklet.js + public/dsp.wasm) -> destination, one AudioContext per frame.
// See docs/firefox-feasibility.md for what this reaches (most sites) and what it can't (DRM video
// such as Netflix, cross-origin media without CORS, audio made with Web Audio or never put in the
// page, pages whose CSP blocks WebAssembly).
//
// Quiet by default: nothing is set up, and the background isn't asked anything, until media
// actually plays in a frame. createMediaElementSource can't be undone, so "off" after "on" keeps
// the element routed straight to the speakers, unprocessed.

import { toParams, type BgMessage, type HelloReply, type InpageMessage, type Meters, type Settings } from '@/utils/messages';

const TAG = '[live-limiter]';

// Firefox content scripts run in an Xray sandbox: objects created here belong to the sandbox, and
// the page-owned AudioWorkletNode can't structured-clone them (DataCloneError). cloneInto copies
// them into the page's compartment first. Safari has no such sandbox (and no cloneInto).
declare function cloneInto<T>(obj: T, target: Window): T;
const toPage = <T>(o: T): T => (typeof cloneInto === 'function' ? cloneInto(o, window) : o);

const NOTICE = {
  eme: "This page's video is DRM-protected (Netflix, Disney+, Prime Video…). The browser doesn't let extensions process it, so it plays unprocessed.",
  crossOrigin: "This page's audio comes from another site that doesn't allow it to be processed, so it plays unprocessed.",
  engine: "This page's security policy blocks the audio processor, so it plays unprocessed.",
  silent: import.meta.env.SAFARI
    ? "Safari doesn't give this page's sound to extensions (streamed video such as YouTube does this), so it plays unprocessed."
    : "The browser isn't giving this page's sound to Live Limiter, so it plays unprocessed.",
} as const;

class Stalled extends Error {
  constructor(readonly step: string) {
    super(`stuck ${step}`);
  }
}
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

interface Engine {
  ctx: AudioContext;
  node: AudioWorkletNode;
  sources: MediaElementAudioSourceNode[];
  meters: Meters | null;
  /** the DSP trapped: the worklet passes audio through unprocessed */
  dspError: string | null;
  /** the node itself died (processorerror): sources go straight to the speakers */
  dead: boolean;
}

export default defineContentScript({
  matches: ['<all_urls>'],
  include: ['firefox', 'safari'],
  allFrames: true,
  runAt: 'document_start',
  main() {
    let active = false;
    let params = toParams({});
    let building: Promise<Engine | null> | null = null;
    let engine: Engine | null = null;
    /** why the engine couldn't be built (reported in place of meters) */
    let failure: string | null = null;
    /** a reason some media here was left alone */
    let skipped: keyof typeof NOTICE | null = null;
    let asked: Promise<void> | null = null;
    const hooked = new WeakSet<HTMLMediaElement>();
    const encrypted = new WeakSet<HTMLMediaElement>();

    function route(e: Engine) {
      for (const src of e.sources) {
        src.disconnect();
        src.connect(active && !e.dead ? e.node : e.ctx.destination);
      }
    }

    /** what build() is doing right now, for the popup while nothing else can be reported */
    let starting: { step: string; since: number; ctx: AudioContext | null } | null = null;

    /** `p`, or a rejection naming the step if it takes longer than `ms` */
    function limit<T>(p: Promise<T>, ms: number): Promise<T> {
      const step = starting?.step ?? 'starting';
      let t: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => (t = setTimeout(() => reject(new Stalled(step)), ms)));
      return Promise.race([p, late]).finally(() => clearTimeout(t));
    }

    /** Resolves once the context is running. Safari keeps a context made without a click on the page
     * suspended (and the processor isn't created until it runs): resume() retries on every click/key. */
    function running(ctx: AudioContext): Promise<void> {
      if (ctx.state === 'running') return Promise.resolve();
      return new Promise((resolve) => {
        const check = () => {
          if (ctx.state !== 'running') return;
          ctx.removeEventListener('statechange', check);
          resolve();
        };
        ctx.addEventListener('statechange', check);
      });
    }

    async function loadModule(ctx: AudioContext) {
      const url = browser.runtime.getURL('/worklet.js');
      try {
        await limit(ctx.audioWorklet.addModule(url), 4000);
      } catch (err) {
        // Safari: the page's worklet may not load the extension's URL. The same code from a blob:
        // URL made here belongs to the page (and its CSP still applies).
        console.info(TAG, `${location.host}: worklet module from the extension failed (${errText(err)}), trying a blob: URL`);
        starting!.step = 'loading the worklet module (blob)';
        const code = await limit(fetch(url).then((r) => r.text()), 4000);
        const blob = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
        try {
          await limit(ctx.audioWorklet.addModule(blob), 4000);
        } finally {
          URL.revokeObjectURL(blob);
        }
      }
    }

    async function build(): Promise<Engine | null> {
      let ctx: AudioContext | null = null;
      const step = (s: string) => {
        if (starting) starting.step = s;
      };
      starting = { step: 'creating the audio context', since: Date.now(), ctx: null };
      try {
        ctx = starting.ctx = new AudioContext({ latencyHint: 'interactive' });
        ctx.resume().catch(() => {}); // as early as possible: Safari creates the processor only once it runs
        // The module is loaded by the *page's* document (hence web_accessible_resources), and the
        // page's CSP applies to it and to compiling the wasm inside the worklet.
        step('loading the worklet module');
        await loadModule(ctx);
        step('loading dsp.wasm');
        const wasm = await limit(fetch(browser.runtime.getURL('/dsp.wasm')).then((r) => r.arrayBuffer()), 4000);
        step('creating the processor');
        const node = new AudioWorkletNode(ctx, 'live-limiter', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: 'explicit',
          processorOptions: toPage({ wasm, params }),
        });
        const e: Engine = { ctx, node, sources: [], meters: null, dspError: null, dead: false };
        // Route nothing until the DSP has actually started: a dead worklet would silence the page.
        let started = false;
        const ready = new Promise<void>((resolve, reject) => {
          node.onprocessorerror = (ev) => {
            console.warn(TAG, `${location.host}: processorerror ${started ? 'after' : 'before'} start`, ev);
            e.dead = true;
            // Dying before 'ready' is the page's CSP refusing to compile the wasm in the worklet
            // (Firefox loads the module itself regardless): reported as NOTICE.engine below.
            if (started) failure = 'The audio processor stopped, so this page plays unprocessed. Turn Live Limiter off and on again.';
            route(e); // keep anything already hooked audible, unprocessed
            reject(new Error(started ? 'the audio processor stopped' : 'the audio processor failed to start'));
          };
          node.port.onmessage = ({ data }) => {
            if (data?.type === 'ready') {
              started = true;
              resolve();
            } else if (data?.type === 'meters') {
              e.meters = data.meters;
            } else if (data?.type === 'error') {
              e.dspError = data.message;
              console.error(TAG, `${data.message} (passing audio through unprocessed)`);
            }
          };
        });
        ready.catch(() => {}); // awaited below; a later processorerror mustn't be unhandled
        if (ctx.state !== 'running') step('waiting for the audio context to run (a click on the page)');
        await running(ctx);
        step('starting the processor');
        await limit(ready, 3000);
        node.connect(ctx.destination);
        return e;
      } catch (err) {
        console.warn(TAG, `${location.host}: can't start the audio processor: ${errText(err)}`);
        failure ??=
          err instanceof Stalled
            ? `Live Limiter couldn't start on this page (stuck ${err.step}, audio ${ctx?.state ?? 'not created'}), so it plays unprocessed.`
            : NOTICE.engine;
        ctx?.close().catch(() => {});
        return null;
      } finally {
        starting = null;
      }
    }

    // Media that Web Audio can only ever see as silence. Routing it would mute it, and
    // createMediaElementSource can't be undone, so leave it alone (it plays on, unprocessed).
    function unsafe(el: HTMLMediaElement): keyof typeof NOTICE | null {
      // DRM: decrypted in a path Web Audio can't read.
      if (encrypted.has(el) || el.mediaKeys) return 'eme';
      if (el.srcObject) return null; // a MediaStream (e.g. a call) isn't origin-tainted
      const src = el.currentSrc || el.src;
      if (!src) return null;
      let url: URL;
      try {
        url = new URL(src, location.href);
      } catch {
        return 'crossOrigin';
      }
      // blob: (MSE) data was fetched by the page under CORS rules already.
      if (url.protocol === 'blob:' || url.protocol === 'data:' || url.origin === location.origin) return null;
      // With a crossorigin attribute a failed CORS check fails the load, so if it plays it's readable.
      return el.crossOrigin === null ? 'crossOrigin' : null;
    }

    /**
     * Safari (16, at least) lets streamed media (Media Source Extensions: YouTube and most big video
     * sites) be "connected" to Web Audio but keeps playing it the normal way and feeds the node
     * silence. Spot that, digital silence while the element is audibly playing, and say so.
     */
    function watchInput(e: Engine, el: HTMLMediaElement) {
      let silentFor = 0;
      const tick = setInterval(() => {
        const heard = (e.meters?.inPeakDb ?? -120) > -110;
        if (heard || e.dead || !active) return void clearInterval(tick);
        if (el.paused || el.muted || el.volume === 0) return;
        silentFor += 500;
        if (silentFor >= 3000) {
          clearInterval(tick);
          skipped = 'silent';
          console.warn(TAG, `${location.host}: the processor gets only silence from a playing ${el.currentSrc.startsWith('blob:') ? 'streamed (MSE) ' : ''}<${el.localName}>`);
        }
      }, 500);
    }

    async function hook(el: HTMLMediaElement) {
      if (!active || hooked.has(el)) return;
      const why = unsafe(el);
      if (why) {
        skipped = why; // not marked hooked: checked again on the next 'playing' (the source may change)
        return;
      }
      hooked.add(el);
      building ??= build();
      const e = (engine = await building);
      if (!e || e.dead) {
        hooked.delete(el); // never routed, so it's untouched: try again on the next start
        return;
      }
      try {
        e.sources.push(e.ctx.createMediaElementSource(el));
        route(e);
      } catch (err) {
        console.warn(TAG, `createMediaElementSource: ${String(err)}`);
      }
      resume();
      watchInput(e, el);
    }

    // A context made without user activation starts suspended; media plays into it, so resume it
    // whenever media starts or the user interacts.
    function resume() {
      const ctx = engine?.ctx ?? starting?.ctx;
      if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
    }

    function setParams(s: Settings) {
      params = toParams(s);
      engine?.node.port.postMessage(toPage({ type: 'params', params }));
    }

    function setActive(on: boolean, s?: Settings) {
      active = on;
      if (s) setParams(s);
      if (on && failure) {
        console.info(TAG, `${location.host}: starting again after: ${failure}`);
        // a fresh start retries a failed engine (nothing was routed through it)
        failure = null;
        building = null;
        engine = null;
      }
      if (engine) route(engine);
      if (!on) return;
      resume();
      for (const el of document.querySelectorAll<HTMLMediaElement>('video, audio')) if (!el.paused) void hook(el);
    }

    /** after a moment, say what a slow start is waiting on rather than showing nothing */
    function stillStarting(): string | null {
      if (!starting || Date.now() - starting.since < 1500) return null;
      return starting.ctx?.state === 'suspended'
        ? 'Click anywhere on the page once: the browser only lets Live Limiter start after a click there.'
        : `Live Limiter is starting on this page (${starting.step})…`;
    }

    // Media events don't bubble, but they do pass through a capturing listener on the document,
    // which sees every <video>/<audio> in the page without watching the DOM for them.
    document.addEventListener('encrypted', (ev) => encrypted.add(ev.target as HTMLMediaElement), true);
    document.addEventListener(
      'playing',
      (ev) => {
        const el = ev.target as HTMLMediaElement;
        if (active) return void hook(el);
        // First media in this frame: is the tab switched on? (A start from the popup arrives as a
        // message instead, so asking once per page is enough.)
        asked ??= (browser.runtime.sendMessage({ target: 'background', type: 'hello' } satisfies BgMessage) as Promise<HelloReply>)
          .then((r) => {
            if (r?.active) setActive(true, r.settings);
          })
          .catch(() => {});
      },
      true,
    );
    for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, resume, true);

    browser.runtime.onMessage.addListener((msg: InpageMessage, _sender, sendResponse) => {
      if (msg?.target !== 'inpage') return;
      switch (msg.type) {
        case 'start':
          setActive(true, msg.settings);
          sendResponse({ ok: true });
          return;
        case 'stop':
          setActive(false);
          sendResponse({ ok: true });
          return;
        case 'settings':
          setParams(msg.settings);
          sendResponse({ ok: true });
          return;
        case 'meters': {
          const answer = (reply: Partial<Meters> | null) => {
            sendResponse(reply);
            if (reply) void browser.runtime.sendMessage({ target: 'background', type: 'meters-push', reply } satisfies BgMessage).catch(() => {});
          };
          // Every frame gets this and the first reply wins: frames with a working engine answer
          // right away, frames with only a reason to report answer a little later, the rest never.
          if (!active) return; // stopped: the engine lingers (media stays routed) but isn't processing
          if (engine && !engine.dead) {
            const notice = skipped && NOTICE[skipped];
            answer(
              engine.meters || engine.dspError || notice
                ? { ...engine.meters, ctxState: engine.ctx.state, ...(engine.dspError && { dspError: engine.dspError }), ...(notice && { notice }) }
                : null,
            );
            return;
          }
          const notice = failure ?? (skipped && NOTICE[skipped]) ?? stillStarting();
          if (!notice) return;
          setTimeout(() => answer({ notice }), 150);
          return true;
        }
      }
    });
  },
});
