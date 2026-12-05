// AudioWorklet processor: hands each 128-frame block to the Rust DSP core (WASM).
// Plain JS (not bundled) because AudioWorkletGlobalScope has no window/DOM and loads via addModule.
//
// processorOptions: { wasm: ArrayBuffer, params: [[id, value], ...] }
// port in:  { type: 'params', params: [[id, value], ...] }
// port out: { type: 'meters', meters: { ... } } roughly every 40 ms
//           { type: 'error', message }  if the DSP traps; audio then passes through unprocessed

const METER_EVERY_BLOCKS = 16;

class LiveLimiterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { wasm, params } = options.processorOptions;
    // Synchronous compile is fine here: the module is ~20 KB and we're off the main thread.
    const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), {});
    this.ex = instance.exports;
    this.handle = this.ex.ll_new(sampleRate);
    this.views();
    this.setParams(params);
    this.blocks = 0;
    this.inPeak = 0;
    this.outPeak = 0;
    this.port.onmessage = (e) => {
      if (e.data?.type === 'params' && !this.failed) this.trap(() => this.setParams(e.data.params));
    };
    this.port.postMessage({ type: 'ready', latency: this.ex.ll_latency(this.handle), sampleRate });
  }

  // A wasm trap leaves the instance unusable, and an exception escaping process() makes Chrome
  // stop the node for good (= silent tab). Contain it: report once, then pass audio through.
  trap(fn) {
    try {
      fn();
    } catch (e) {
      this.failed = true;
      this.port.postMessage({ type: 'error', message: `DSP crashed: ${e?.message ?? e}` });
    }
  }

  views() {
    const buf = this.ex.memory.buffer;
    this.buf = buf;
    this.L = new Float32Array(buf, this.ex.ll_buffer(this.handle, 0), 1024);
    this.R = new Float32Array(buf, this.ex.ll_buffer(this.handle, 1), 1024);
  }

  setParams(params) {
    for (const [id, v] of params ?? []) {
      if (typeof v === 'number' && Number.isFinite(v)) this.ex.ll_set_param(this.handle, id, v);
    }
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    const n = output[0].length;
    if (!input || input.length === 0) {
      // Upstream not connected / no data yet: emit silence, keep running.
      return true;
    }
    // WASM memory may have grown (and detached our views) since the last block.
    if (this.ex.memory.buffer !== this.buf) this.views();

    const l = input[0];
    const r = input.length > 1 ? input[1] : input[0];
    for (let i = 0; i < n; i++) this.inPeak = Math.max(this.inPeak, Math.abs(l[i]), Math.abs(r[i]));
    if (!this.failed) {
      this.trap(() => {
        this.L.set(l);
        this.R.set(r);
        this.ex.ll_process(this.handle, n);
      });
    }
    if (this.failed) {
      output[0].set(l);
      if (output.length > 1) output[1].set(r);
    } else {
      output[0].set(this.L.subarray(0, n));
      if (output.length > 1) output[1].set(this.R.subarray(0, n));
    }
    for (const ch of output) for (let i = 0; i < n; i++) this.outPeak = Math.max(this.outPeak, Math.abs(ch[i]));

    if (++this.blocks % METER_EVERY_BLOCKS === 0 && !this.failed) {
      const m = (id) => this.ex.ll_meter(this.handle, id);
      this.port.postMessage({
        type: 'meters',
        meters: {
          levelerDb: m(0),
          lowGr: m(1),
          lowMidGr: m(2),
          highMidGr: m(3),
          highGr: m(4),
          limiterGr: m(5),
          inputLufs: m(6),
          outputLufs: m(7),
          // what actually leaves the worklet toward the speakers (dBFS, -120 = silence)
          inPeakDb: 20 * Math.log10(this.inPeak + 1e-6),
          outPeakDb: 20 * Math.log10(this.outPeak + 1e-6),
        },
      });
      this.inPeak = this.outPeak = 0;
    }
    return true;
  }
}

registerProcessor('live-limiter', LiveLimiterProcessor);
