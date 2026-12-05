// Tests the shipped artifacts (public/dsp.wasm + public/worklet.js) the way Chrome will load them.
// Run: npm run test:wasm  (builds the wasm first)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const wasmBytes = readFileSync(new URL('../public/dsp.wasm', import.meta.url));
const workletSrc = readFileSync(new URL('../public/worklet.js', import.meta.url), 'utf8');
const SR = 48000;

test('wasm module is self-contained (no imports) and exports the C ABI', () => {
  const mod = new WebAssembly.Module(wasmBytes);
  assert.deepEqual(WebAssembly.Module.imports(mod), []);
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  for (const n of ['memory', 'll_new', 'll_free', 'll_buffer', 'll_process', 'll_set_param', 'll_meter', 'll_latency']) {
    assert.ok(names.includes(n), `missing export ${n}`);
  }
  assert.ok(wasmBytes.byteLength < 200_000, `wasm is ${wasmBytes.byteLength} bytes`);
});

test('FFI: latency, limiting, bypass, robustness', () => {
  const ex = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
  const h = ex.ll_new(SR);
  assert.equal(ex.ll_latency(h), 245);

  const views = () => [0, 1].map((c) => new Float32Array(ex.memory.buffer, ex.ll_buffer(h, c), 1024));
  let peak = 0;
  // 3 s of a loud 1 kHz sine at +6 dBFS (clipping-level input).
  for (let b = 0; b < (3 * SR) / 128; b++) {
    const [L, R] = views();
    for (let i = 0; i < 128; i++) {
      const t = (b * 128 + i) / SR;
      L[i] = R[i] = 2 * Math.sin(2 * Math.PI * 1000 * t);
    }
    ex.ll_process(h, 128);
    if (b > 50) for (let i = 0; i < 128; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  }
  assert.ok(20 * Math.log10(peak) <= -0.99, `sample peak ${20 * Math.log10(peak)} dBFS`);
  // steady +6 dBFS: the leveler should be cutting hard, the limiter catching what's left
  assert.ok(ex.ll_meter(h, 0) < -6, `leveler gain ${ex.ll_meter(h, 0)} dB`);
  for (const id of [1, 2, 3, 4, 5]) assert.ok(ex.ll_meter(h, id) <= 0, `band/limiter GR meter ${id}`);
  // output loudness meter is live and sane (leveler pulls this hot sine down toward its target)
  const outLufs = ex.ll_meter(h, 7);
  assert.ok(outLufs > -30 && outLufs < 0.5, `output LUFS ${outLufs}`);

  // +12 dB output gain goes into the limiter: still under the ceiling
  ex.ll_set_param(h, 2, 12);
  peak = 0;
  for (let b = 0; b < SR / 128; b++) {
    const [L, R] = views();
    for (let i = 0; i < 128; i++) L[i] = R[i] = 0.05 * Math.sin(2 * Math.PI * 440 * ((b * 128 + i) / SR));
    ex.ll_process(h, 128);
    if (b > 50) for (let i = 0; i < 128; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  }
  assert.ok(20 * Math.log10(peak) <= -0.99, `+12 dB output: sample peak ${20 * Math.log10(peak)} dBFS`);
  ex.ll_set_param(h, 2, 0);

  // NaN in -> finite out
  {
    const [L, R] = views();
    L.fill(NaN, 0, 128);
    R.fill(Infinity, 0, 128);
    ex.ll_process(h, 128);
    const [L2, R2] = views();
    for (let i = 0; i < 128; i++) assert.ok(Number.isFinite(L2[i]) && Number.isFinite(R2[i]));
  }

  // bypass: bit-exact dry signal, delayed by exactly the latency (245) so A/B stays in sync
  ex.ll_set_param(h, 0, 1);
  const sig = (i) => Math.fround(Math.sin(i) * 1.7);
  const got = [];
  for (let b = 0; b < 4; b++) {
    const [L, R] = views();
    for (let i = 0; i < 128; i++) L[i] = R[i] = sig(b * 128 + i);
    ex.ll_process(h, 128);
    got.push(...views()[0].subarray(0, 128));
  }
  for (let i = 245; i < 512; i++) assert.equal(got[i], sig(i - 245), `bypass sample ${i}`);

  ex.ll_free(h);
});

function loadWorklet() {
  let Proc;
  const posted = [];
  class AudioWorkletProcessor {
    constructor() {
      this.port = { postMessage: (m) => posted.push(m), onmessage: null };
    }
  }
  const ctx = vm.createContext({
    AudioWorkletProcessor,
    registerProcessor: (name, cls) => {
      assert.equal(name, 'live-limiter');
      Proc = cls;
    },
    sampleRate: SR,
    WebAssembly,
    Float32Array,
  });
  vm.runInContext(workletSrc, ctx, { filename: 'worklet.js' });
  return { Proc, posted };
}

test('worklet processes blocks, posts ready + meters, accepts params', () => {
  const { Proc, posted } = loadWorklet();
  const wasm = wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength);
  const p = new Proc({ processorOptions: { wasm, params: [[1, 1.0]] } });
  // objects from the vm realm: compare structurally via JSON
  assert.equal(JSON.stringify(posted[0]), JSON.stringify({ type: 'ready', latency: 245, sampleRate: SR }));

  const inL = new Float32Array(128);
  const inR = new Float32Array(128);
  const out = [new Float32Array(128), new Float32Array(128)];
  let peak = 0;
  for (let b = 0; b < 400; b++) {
    for (let i = 0; i < 128; i++) {
      const t = (b * 128 + i) / SR;
      inL[i] = 1.5 * Math.sin(2 * Math.PI * 220 * t);
      inR[i] = 1.5 * Math.sin(2 * Math.PI * 330 * t);
    }
    assert.equal(p.process([[inL, inR]], [out]), true);
    if (b > 10) for (const ch of out) for (const v of ch) peak = Math.max(peak, Math.abs(v));
  }
  assert.ok(peak > 0.1 && peak <= 0.892, `peak ${peak}`);
  const meters = posted.filter((m) => m.type === 'meters');
  assert.equal(meters.length, 400 / 16);
  assert.ok(meters.at(-1).meters.inputLufs > -20, JSON.stringify(meters.at(-1)));
  assert.ok(Number.isFinite(meters.at(-1).meters.outputLufs), 'outputLufs meter posted');

  // mono input is duplicated to both channels; no input -> keeps running
  p.port.onmessage({ data: { type: 'params', params: [[0, 1]] } }); // bypass (dry, latency-delayed)
  inL.fill(0.25);
  for (let b = 0; b < 3; b++) p.process([[inL]], [out]);
  assert.equal(out[1][5], 0.25);
  assert.equal(p.process([[]], [out]), true);
});

test('regression: undefined/NaN params never silence the worklet', () => {
  // An older background sent settings without ceilingDb -> [3, undefined] -> NaN ceiling ->
  // wasm trap inside process() -> Chrome stops the node -> silent tab.
  const { Proc, posted } = loadWorklet();
  const wasm = wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength);
  const p = new Proc({ processorOptions: { wasm, params: [[1, 0.6], [3, undefined], [2, NaN], [4, '2']] } });
  p.port.onmessage({ data: { type: 'params', params: [[3, undefined], [3, null], [1, Infinity]] } });
  const inL = new Float32Array(128);
  const out = [new Float32Array(128), new Float32Array(128)];
  let peak = 0;
  for (let b = 0; b < 200; b++) {
    for (let i = 0; i < 128; i++) inL[i] = 0.3 * Math.sin(2 * Math.PI * 440 * ((b * 128 + i) / SR));
    assert.equal(p.process([[inL, inL]], [out]), true);
    if (b > 20) for (const v of out[0]) peak = Math.max(peak, Math.abs(v));
  }
  assert.ok(peak > 0.05, `output went silent (peak ${peak})`);
  assert.equal(posted.filter((m) => m.type === 'error').length, 0);
});

test('a DSP trap is contained: audio passes through and an error is reported', () => {
  const { Proc, posted } = loadWorklet();
  const wasm = wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength);
  const p = new Proc({ processorOptions: { wasm, params: [] } });
  p.ex = { ...p.ex, ll_process: () => { throw new WebAssembly.RuntimeError('unreachable'); } };
  const inL = new Float32Array(128).fill(0.25);
  const out = [new Float32Array(128), new Float32Array(128)];
  assert.equal(p.process([[inL, inL]], [out]), true);
  assert.equal(p.process([[inL, inL]], [out]), true);
  assert.equal(out[0][7], 0.25, 'should pass input through after a trap');
  const errs = posted.filter((m) => m.type === 'error');
  assert.equal(errs.length, 1);
  assert.match(errs[0].message, /DSP crashed/);
});
