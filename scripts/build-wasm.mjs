// Builds the Rust DSP core to WASM and drops it in public/ for the AudioWorklet.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
const out = 'dsp/target/wasm32-unknown-unknown/release/live_limiter_dsp.wasm';

run('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', '-p', 'live-limiter-dsp', '--manifest-path', 'dsp/Cargo.toml']);
// wasm-opt comes from the pinned "binaryen" dev dependency (npm run puts it on PATH).
run('wasm-opt', [
  '-O3', '--strip-debug',
  '--enable-simd', '--enable-bulk-memory', '--enable-nontrapping-float-to-int',
  '--enable-sign-ext', '--enable-mutable-globals', '--enable-multivalue', '--enable-reference-types',
  out, '-o', 'public/dsp.wasm',
]);
console.log(`public/dsp.wasm: ${(statSync('public/dsp.wasm').size / 1024).toFixed(1)} KiB`);
