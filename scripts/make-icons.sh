#!/usr/bin/env bash
# Rasterize store/icon*.svg into public/icon/<size>.png (WXT picks these up for the manifest).
# Needs rsvg-convert (brew install librsvg). The PNGs are committed, so this only runs on icon changes.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p public/icon
for s in 16; do rsvg-convert -w $s -h $s store/icon-small.svg -o public/icon/$s.png; done
for s in 32 48 128; do rsvg-convert -w $s -h $s store/icon.svg -o public/icon/$s.png; done
ls -l public/icon
