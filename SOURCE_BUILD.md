# Building the Firefox add-on from source

Built on macOS (x86_64). The only generated binary is `dsp.wasm`, compiled from the Rust in
`dsp/core`; the JavaScript is bundled and minified by WXT (Vite) from `entrypoints/` and `utils/`.

## Tools

- Node 26.14.0 (see `.nvmrc`) and its bundled npm 11
- rustup. `rust-toolchain.toml` selects Rust 1.100.1 and the `wasm32-unknown-unknown` target

Binaryen's `wasm-opt` is installed by `npm ci` (the pinned `binaryen` package).

## Build

```bash
npm ci
npm run build:firefox
```

The add-on is in `dist/firefox-mv2/`.
