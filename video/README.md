# EclipseOS demo video

A Remotion project that renders the submission video (about 2:22, 1920×1080, 30 fps) from:

- **Fresh footage of the site**, captured frame by frame from `ui/` with the page clock frozen and stepped
  (`capture/`), so it shows the current labels and numbers.
- **Real data**: the deadline histograms are drawn from `results/timing/*.json`, all 2,870 decisions per run.
- **Narration** rendered with ElevenLabs from `scripts/script.json`, with word timings for the captions.
- **Sound**: an ambient bed and a few effects generated with ElevenLabs sound effects (`public/sfx/`). No music.

## Render

```bash
npm install
npx remotion render EclipseOS out/eclipseos.mp4 --browser-executable="$(which chromium || echo /path/to/chrome)"
```

## Add your QNX terminal recording (recommended)

1. On the machine with the QNX VM, start a screen recording, then run:

   ```bash
   qnx/eclipse.sh showcase
   ```

   It prints a paced tour of EclipseOS on the QNX 8.0 target: `uname`, the flight stack under `pidin` with its priorities,
   `slay -s KILL eclipse_core` and the restart, `cat /dev/eclipse/status`, and the flight tests ending in `ALL-QNX-TESTS-PASSED`.
   Use a large terminal font (about 20 pt) and a dark theme.
2. Trim it to about 20 seconds and save it as `public/qnx_terminal.mp4`.
3. Render with it. It is inserted after the "On QNX 8.0" section:

   ```bash
   npx remotion render EclipseOS out/eclipseos.mp4 --props='{"qnxClip":"qnx_terminal.mp4","qnxClipSeconds":20}'
   ```

   Keep the total under 3:00 (the video is about 2:22 without it).

## Re-capture the footage

```bash
cd ../ui && npm run build && npx vite preview --port 4173 &
cd ../video/capture && ./run_all.sh && ./encode.sh
```

## Change the narration

Edit `scripts/script.json`, then `python3 scripts/voice.py [s1 s2 ...]` (needs `ELEVENLABS_API_KEY`).
Scene lengths follow the narration automatically.
