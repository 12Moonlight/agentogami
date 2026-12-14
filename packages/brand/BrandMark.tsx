import type { SVGProps } from "react";

export type MarkState = "static" | "reveal" | "idle" | "thinking" | "speaking" | "done";

export type BrandMarkProps = {
  /** Width and height in px. Below 20 px the mark switches to a tighter framing so it stays crisp at 16 px. */
  size?: number;
  /** Motion state; change it to replay "reveal" or "done". */
  state?: MarkState;
  /** One color (currentColor). Use on solid fills where two-tone brand colors would disappear. */
  mono?: boolean;
  /** Accessible name. Leave empty when a visible label sits next to it. */
  title?: string;
} & Omit<SVGProps<SVGSVGElement>, "children" | "title">;

/**
 * Agentogami mark: the folded "a" origami lettermark.
 * Four paper facets form the bowl, a valley-folded strip forms the stem, and the folded indigo diamond (.bm-agent)
 * is the agent the brain designs. Colors (the Indigo design tokens) and motion live in brand-motion.css.
 */
export function BrandMark({ size = 32, state = "static", mono = false, title, className, ...rest }: BrandMarkProps) {
  const compact = size < 20;
  return (
    <svg
      viewBox={compact ? "6 2 46 56" : "0 0 64 64"}
      width={size}
      height={size}
      className={`bm bm-agentogami${className ? ` ${className}` : ""}`}
      data-state={state}
      data-mono={mono ? "" : undefined}
      data-compact={compact ? "" : undefined}
      role={title ? "img" : undefined}
      aria-label={title || undefined}
      aria-hidden={title ? undefined : true}
      focusable="false"
      {...rest}
    >
      <g className="bm-bowl">
        <polygon className="bm-facet bm-f1 bm-pl" points="9,39 26,22 26,32 19,39" />
        <polygon className="bm-facet bm-f2 bm-pd" points="26,22 43,39 33,39 26,32" />
        <polygon className="bm-facet bm-f3 bm-pl" points="43,39 26,56 26,46 33,39" />
        <polygon className="bm-facet bm-f4 bm-pd" points="26,56 9,39 19,39 26,46" />
      </g>
      <g className="bm-stem">
        <polygon className="bm-s1 bm-pl" points="38.5,27.5 43,24.5 43,56 38.5,56" />
        <polygon className="bm-s2 bm-pd" points="43,24.5 47.5,21.5 47.5,56 43,56" />
      </g>
      <circle className="bm-halo" cx="43" cy="11" r="6.5" />
      <polygon className="bm-burst" points="43,3 51,11 43,19 35,11" />
      <g className="bm-agent">
        <polygon className="bm-d1 bm-al" points="43,4.5 43,17.5 36.5,11" />
        <polygon className="bm-d2 bm-ad" points="43,4.5 49.5,11 43,17.5" />
      </g>
    </svg>
  );
}
