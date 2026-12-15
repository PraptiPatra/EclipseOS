#!/usr/bin/env bash
# frames/<shot>/*.jpg (15 fps) → ../public/cap/<shot>.mp4 at 30 fps.
# In-between frames are blended (not duplicated, not motion-interpolated: that smears UI text),
# which keeps camera moves over the footage smooth. Clips that play slowed are slowed here,
# so the video never repeats frames unevenly.
cd "$(dirname "$0")"
enc() { # shot, input fps, output name
  ffmpeg -v error -y -framerate "$2" -i "frames/$1/%04d.jpg" -vf "framerate=fps=30,format=yuv420p" \
    -c:v libx264 -crf 14 -preset medium -tune film ../public/cap/$3.mp4 && echo "$3 ok"
}
for d in frames/*/; do s=$(basename "$d"); enc "$s" 15 "$s"; done
[ -d frames/qnx_hang ] && enc qnx_hang 10.8 qnx_hang_slow   # 0.72× speed
[ -d frames/hero ] && enc hero 10.5 hero_slow               # 0.7× speed
