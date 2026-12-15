// How a word is said, where it differs from how it is written in ECHO's caption.
// Shared by voice.mjs (recording) and align.mjs (caption timing).
export const say = (t) => t
  .replace(/\bQNX\b/g, "cue-nix")
  .replace(/\bEclipseOS\b/g, "Eclipse O S")
  .replace(/\bCPU\b/g, "C P U");
