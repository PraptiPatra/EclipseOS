import React from "react";
import { Composition } from "remotion";
import { EclipseVideo, layout, type Props } from "./Video";
import { FPS } from "./theme";

// To add your own QNX terminal recording: put it at public/qnx_terminal.mp4 and render with
//   npx remotion render EclipseOS out/eclipseos.mp4 --props='{"qnxClip":"qnx_terminal.mp4","qnxClipSeconds":20}'
const defaults: Props = { qnxClip: "", qnxClipSeconds: 0 };

export const Root: React.FC = () => (
  <Composition
    id="EclipseOS"
    component={EclipseVideo}
    width={1920}
    height={1080}
    fps={FPS}
    durationInFrames={layout(defaults).total}
    defaultProps={defaults}
    calculateMetadata={({ props }) => ({ durationInFrames: layout(props as Props).total })}
  />
);
