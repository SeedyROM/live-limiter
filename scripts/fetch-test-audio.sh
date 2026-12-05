#!/usr/bin/env bash
# Downloads CC-licensed movie audio for offline testing and converts it to 48 kHz float WAV.
#   Tears of Steel (c) Blender Foundation | mango.blender.org — CC BY 3.0
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p test-audio/src
if [ ! -f test-audio/src/tearsofsteel-stereo.flac ]; then
  curl -L --fail -o test-audio/src/tearsofsteel-stereo.flac https://media.xiph.org/tearsofsteel/tearsofsteel-stereo.flac
fi
ffmpeg -v error -y -i test-audio/src/tearsofsteel-stereo.flac -ar 48000 -ac 2 -c:a pcm_f32le test-audio/tos.wav
echo "wrote test-audio/tos.wav — try: npm run render -- test-audio/tos.wav test-audio/out.wav --intensity 0.6"

# 60 s clip (03:33, dialogue into action) muxed with a test pattern, for the browser e2e (tests/e2e.mjs)
mkdir -p test-audio/e2e
ffmpeg -v error -y -f lavfi -i testsrc2=size=640x360:rate=24 -ss 213 -t 60 -i test-audio/src/tearsofsteel-stereo.flac \
  -t 60 -c:v libvpx -deadline realtime -cpu-used 8 -b:v 400k -c:a libopus -b:a 160k -shortest test-audio/e2e/tos.webm
echo "wrote test-audio/e2e/tos.webm (e2e video)"
