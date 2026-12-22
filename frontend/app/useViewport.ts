import { useSyncExternalStore } from "react";

// Up to this the sidebar becomes a drawer.
const MOBILE_MAX = 768;
// So it does on a phone turned sideways, which is wider but too short to fit it.
const LANDSCAPE_PHONE = { width: 950, height: 500 };
// The detail panel (420px) sits beside the grid only when the sidebar, the page
// padding and one full card still fit next to it. Below this it slides over.
const SIDE_PANEL_MIN = 1200;

type Size = "mobile" | "compact" | "wide";

function subscribe(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readSize(): Size {
  const { innerWidth: width, innerHeight: height } = window;
  if (width <= MOBILE_MAX) return "mobile";
  if (width <= LANDSCAPE_PHONE.width && height <= LANDSCAPE_PHONE.height) return "mobile";
  return width < SIDE_PANEL_MIN ? "compact" : "wide";
}

/** Known on the first client render, so a phone never flashes the desktop layout. */
export function useViewport() {
  const size = useSyncExternalStore<Size>(subscribe, readSize, () => "wide");
  return { isMobile: size === "mobile", hasSidePanel: size === "wide" };
}
