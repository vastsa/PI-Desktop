import { useSyncExternalStore } from "react";
import mascotMotionDarkUrl from "../assets/home-mascot-dark.gif";
import mascotMotionLightUrl from "../assets/home-mascot-light.gif";
import mascotStillDarkUrl from "../assets/home-mascot-still-dark.png";
import mascotStillLightUrl from "../assets/home-mascot-still-light.png";

function subscribeToWindowActivity(update: () => void) {
  window.addEventListener("focus", update);
  window.addEventListener("blur", update);
  document.addEventListener("visibilitychange", update);
  return () => {
    window.removeEventListener("focus", update);
    window.removeEventListener("blur", update);
    document.removeEventListener("visibilitychange", update);
  };
}

function isWindowActive() {
  return !document.hidden && document.hasFocus();
}

export function HomeMascotLogo() {
  const active = useSyncExternalStore(subscribeToWindowActivity, isWindowActive, () => false);
  return (
    <span
      className="home-mascot-logo"
      data-active={active}
      data-testid="home-mascot-logo"
      aria-hidden="true"
    >
      <img
        className="home-mascot-motion home-mascot-dark"
        src={mascotMotionDarkUrl}
        alt=""
        width={100}
        height={100}
        draggable={false}
      />
      <img
        className="home-mascot-motion home-mascot-light"
        src={mascotMotionLightUrl}
        alt=""
        width={100}
        height={100}
        draggable={false}
      />
      <img
        className="home-mascot-still home-mascot-dark"
        src={mascotStillDarkUrl}
        alt=""
        width={100}
        height={100}
        draggable={false}
      />
      <img
        className="home-mascot-still home-mascot-light"
        src={mascotStillLightUrl}
        alt=""
        width={100}
        height={100}
        draggable={false}
      />
    </span>
  );
}
