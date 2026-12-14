import type { MutableRefObject } from "react";
import { BrandMark } from "./BrandMark";
import { SpeakingRing } from "./SpeakingRing";

export type AgentState = "idle" | "thinking" | "speaking" | "done";

export type AgentAvatarProps = {
  /** Outer size in px: 36 in a panel header, 120 to 200 on a voice screen. */
  size?: number;
  state?: AgentState;
  /** Live voice level 0..1 from useAudioLevel or useTextLevel. Drives the wave while speaking. */
  levelRef?: MutableRefObject<number>;
  /** Voice level as a plain number, for demos. */
  level?: number;
  /** Accessible name. Pass "" when a visible name sits right next to the avatar (a panel header),
   *  so screen readers don't hear the name twice. */
  label?: string;
};

/**
 * The agent's face: the mark on a round disc, inside a lit ring.
 * It replaces the design kit's `ring-light` avatar (an icon on a tile): the ring stays lit with
 * the same soft glow, and while the agent talks a sound wave travels around it.
 * idle      still mark, lit ring
 * thinking  the agent part moves (see BRAND.md); ring stays quiet
 * speaking  the ring becomes a travelling sound wave and the agent part beats with the voice
 * done      the agent part turns green once, with a small burst
 */
export function AgentAvatar({ size = 36, state = "idle", levelRef, level, label = "agentogami brain" }: AgentAvatarProps) {
  return (
    <SpeakingRing size={size} speaking={state === "speaking"} levelRef={levelRef} level={level}>
      <BrandMark size={Math.round(size * 0.56)} state={state === "idle" ? "static" : state} title={label} />
    </SpeakingRing>
  );
}
