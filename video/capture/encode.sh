#!/usr/bin/env bash
# frames/<shot>/*.jpg (15 fps) → ../public/cap/<shot>.mp4 at 30 fps.
cd "$(dirname "$0")"
for d in frames/*/; do
  s=$(basename "$d")
  # no motion interpolation: it smears UI text; each captured frame is shown twice
  ffmpeg -v error -y -framerate 15 -i "$d/%04d.jpg" -vf "fps=30,format=yuv420p" \
    -c:v libx264 -crf 14 -preset slow -tune animation ../public/cap/$s.mp4 && echo "$s ok"
done
