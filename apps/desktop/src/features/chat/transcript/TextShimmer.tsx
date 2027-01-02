import { memo } from "react";

/** One text node keeps the label readable without re-painting a clipped gradient. */
export const TextShimmer = memo(function TextShimmer({ text, active = true }: {
  text: string;
  active?: boolean;
}) {
  return <span className="text-shimmer" data-active={active}>{text}</span>;
});
