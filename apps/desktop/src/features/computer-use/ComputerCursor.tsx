import { createRoot } from "react-dom/client";
import type { ComputerCursorEvent } from "@pi-desktop/shared";
import { computerUseApi } from "./computer-use-api";
import "../../styles/computer-cursor.css";

type DrawEvent = Extract<ComputerCursorEvent, { x: number }>;

function feedbackFor(event: DrawEvent) {
  if (event.kind === "move") return event.action === "long_press" ? "holding" : undefined;
  if (event.kind === "type") return "type";
  return event.action;
}

function ComputerCursor({ event }: { event: DrawEvent }) {
  const left = event.x - (event.overlayOrigin?.x ?? window.screenX);
  const top = event.y - (event.overlayOrigin?.y ?? window.screenY);
  const feedback = feedbackFor(event);
  return (
    <svg className="computer-cursor" viewBox="-26 -26 60 60" width="60" height="60" style={{ left, top }}>
      {feedback && (
        <g className="computer-cursor-feedback" data-action={feedback}>
          <circle r="14" />
          {feedback === "right_click" && <path d="M0 -14 A14 14 0 0 1 0 14 Z" />}
          {feedback === "double_click" && <circle r="9" />}
          {feedback === "holding" && <circle className="computer-cursor-hold" r="14" pathLength="1" />}
        </g>
      )}
      <path
        className="computer-cursor-pointer"
        d="M0 0 V21.5 L5.5 16 L9.5 25.5 L14 23.5 L10 14.5 H18 Z"
        fill="#111113"
        stroke="white"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  let sequence = 0;
  const unsubscribe = computerUseApi.onCursor((event) => {
    root.render("x" in event ? <ComputerCursor key={++sequence} event={event} /> : null);
  });
  window.addEventListener("pagehide", unsubscribe, { once: true });
}
