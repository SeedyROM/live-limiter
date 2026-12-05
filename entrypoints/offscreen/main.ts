// Offscreen document: owns the AudioContext. Each captured tab gets
//   MediaStreamSource -> AudioWorkletNode (Rust/WASM chain) -> destination.
// tabCapture mutes the tab's own output, so what you hear is only the processed signal.

import { toParams, type Meters, type OffscreenEvent, type OffscreenMessage, type Settings } from '@/utils/messages';

interface Session {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  node: AudioWorkletNode;
  meters: Meters | null;
  error: string | null;
}

let ctx: AudioContext | null = null;
let wasmBytes: ArrayBuffer | null = null;
const sessions = new Map<number, Session>();

async function ensureEngine(): Promise<AudioContext> {
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule(browser.runtime.getURL('/worklet.js'));
    wasmBytes = await (await fetch(browser.runtime.getURL('/dsp.wasm'))).arrayBuffer();
  }
  if (ctx.state === 'suspended') await ctx.resume();
  return ctx;
}

async function start(tabId: number, streamId: string, settings: Settings) {
  await stop(tabId);
  const ac = await ensureEngine();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      // Chrome-specific tab capture constraints.
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId },
    } as MediaTrackConstraints,
    video: false,
  });
  const source = ac.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ac, 'live-limiter', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    processorOptions: { wasm: wasmBytes!.slice(0), params: toParams(settings) },
  });
  const session: Session = { stream, source, node, meters: null, error: null };
  node.port.onmessage = (e) => {
    if (e.data?.type === 'meters') session.meters = e.data.meters;
    if (e.data?.type === 'error') {
      session.error = e.data.message;
      console.error(`[live-limiter] tab ${tabId}: ${e.data.message} (passing audio through unprocessed)`);
    }
    if (e.data?.type === 'ready') console.info(`[live-limiter] tab ${tabId}: ${e.data.sampleRate} Hz, DSP latency ${e.data.latency} samples, output latency ${(ac.outputLatency * 1000).toFixed(1)} ms`);
  };
  source.connect(node).connect(ac.destination);
  stream.getAudioTracks()[0]?.addEventListener('ended', () => {
    void stop(tabId);
    const ev: OffscreenEvent = { target: 'background', type: 'ended', tabId };
    browser.runtime.sendMessage(ev).catch(() => {});
  });
  sessions.set(tabId, session);
}

async function stop(tabId: number) {
  const s = sessions.get(tabId);
  if (!s) return;
  sessions.delete(tabId);
  s.source.disconnect();
  s.node.disconnect();
  s.node.port.close();
  s.stream.getTracks().forEach((t) => t.stop());
}

browser.runtime.onMessage.addListener((msg: OffscreenMessage, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  switch (msg.type) {
    case 'start':
      start(msg.tabId, msg.streamId, msg.settings).then(
        () => sendResponse({ ok: true }),
        (err) => sendResponse({ ok: false, error: String(err) }),
      );
      return true;
    case 'stop':
      stop(msg.tabId).then(() => sendResponse({ ok: true }));
      return true;
    case 'settings':
      // each tab has its own site profile; untargeted (older background) means all
      for (const [id, s] of sessions) {
        if (msg.tabId === undefined || id === msg.tabId) s.node.port.postMessage({ type: 'params', params: toParams(msg.settings) });
      }
      sendResponse({ ok: true });
      return;
    case 'meters': {
      const s = sessions.get(msg.tabId);
      if (s?.error) sendResponse({ ...(s.meters ?? {}), dspError: s.error, ctxState: ctx?.state });
      else sendResponse(s?.meters ? { ...s.meters, ctxState: ctx?.state } : null);
      return;
    }
  }
});
