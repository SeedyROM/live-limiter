#!/usr/bin/env bash
# Build Chrome Web Store images into store/. Needs ImageMagick 7 (`magick`) and a popup screenshot
# from the audible e2e run (npm run test:e2e:audible writes test-audio/e2e/popup-movie.png) and
# the options page screenshot (any e2e run writes test-audio/e2e/options.png).
# The store rejects screenshots and promo tiles with alpha, so they're written as 24-bit PNG.
set -euo pipefail
cd "$(dirname "$0")/.."
POPUP=${1:-test-audio/e2e/popup-movie.png}
OPTIONS=${2:-test-audio/e2e/options.png}
BG='#17161a'; FG='#ecebe8'; MUTED='#9a968e'; ACCENT='#ff7a2f'
FONT=$(fc-match -f '%{file}' 'Helvetica Neue:bold' 2>/dev/null || echo Helvetica)
FONT_REG=$(fc-match -f '%{file}' 'Helvetica Neue' 2>/dev/null || echo Helvetica)

cp public/icon/128.png store/icon-128.png

# 1280x800: headline on the left, the real popup on the right
magick -size 1280x800 "xc:$BG" \
  \( "$POPUP" -resize x720 \( +clone -background black -shadow 60x16+0+10 \) +swap -background none -layers merge +repage \) \
  -gravity east -geometry +110+0 -composite \
  -gravity northwest -font "$FONT" -fill "$FG" -pointsize 64 -annotate +100+250 'Hear the dialogue.' \
  -fill "$ACCENT" -annotate +100+330 'Not the explosions.' \
  -font "$FONT_REG" -fill "$MUTED" -pointsize 28 \
  -annotate +100+440 'Real-time leveling, 4-band compression and a' \
  -annotate +100+480 'true-peak limiter for any tab. On your computer,' \
  -annotate +100+520 'nothing recorded, nothing sent.' \
  -alpha remove -alpha off -depth 8 PNG24:store/screenshot-1.png

# 1280x800: quiet hours, with the real options page (cropped to its quiet hours and sites cards) on
# the right, kept at 600 wide so the headline has a clear column of its own.
magick -size 1280x800 "xc:$BG" \
  \( "$OPTIONS" -crop 620x500+170+16 +repage -resize 600x \( +clone -background black -shadow 60x16+0+10 \) +swap -background none -layers merge +repage \) \
  -gravity east -geometry +80+0 -composite \
  -gravity northwest -font "$FONT" -fill "$FG" -pointsize 52 -annotate +90+276 'Quiet hours.' \
  -fill '#9775fa' -annotate +90+342 'For after 10 PM.' \
  -font "$FONT_REG" -fill "$MUTED" -pointsize 24 \
  -annotate +90+436 'Every site gets its own late-night' \
  -annotate +90+470 'profile: flatter and 6 dB quieter.' \
  -annotate +90+504 'Your daytime settings stay put.' \
  -alpha remove -alpha off -depth 8 PNG24:store/screenshot-2.png

# 440x280 small promo tile
magick -size 440x280 "xc:$BG" \
  \( public/icon/128.png -resize 112x112 \) -gravity west -geometry +40+0 -composite \
  -gravity northwest -font "$FONT" -fill "$FG" -pointsize 38 -annotate +170+98 'Live Limiter' \
  -font "$FONT_REG" -fill "$MUTED" -pointsize 19 -annotate +172+150 'Late-night audio' -annotate +172+176 'for any tab' \
  -alpha remove -alpha off -depth 8 PNG24:store/promo-small.png
# 1400x560 marquee promo tile
rsvg-convert -w 224 -h 224 store/icon.svg | magick -size 1400x560 "xc:$BG" \
  \( png:- \) -gravity west -geometry +150+0 -composite \
  -gravity northwest -font "$FONT" -fill "$FG" -pointsize 76 -annotate +450+165 'Live Limiter' \
  -pointsize 44 -annotate +452+285 'Hear the dialogue.' \
  -fill "$ACCENT" -annotate +452+342 'Not the explosions.' \
  -alpha remove -alpha off -depth 8 PNG24:store/promo-marquee.png
ls -l store/*.png
