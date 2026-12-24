import { useEffect, useState } from "react";
import { createUpwardWheelIntent, type UpwardWheelIntent } from "../lib/upward-wheel-intent";

/** One scroller's pending upward wheel, retired with its owner. */
export function useUpwardWheelIntent(): UpwardWheelIntent {
  const [intent] = useState(() =>
    createUpwardWheelIntent(
      (callback) => requestAnimationFrame(callback),
      (handle) => cancelAnimationFrame(handle),
    ),
  );
  useEffect(() => intent.clear, [intent]);
  return intent;
}
