import { detectLaunchMode, LAUNCH_MODE_ATTRIBUTE, LAUNCH_MODE_PARAM, LAUNCH_MODE_STORAGE_KEY, normalizeLaunchMode, resolveLaunchMode, type AppLaunchMode } from "./index";
import { captureChromeHints, parseChromeHints } from "./ui-composition";

export function readStoredLaunchMode(): string | null {
  try {
    return window.sessionStorage.getItem(LAUNCH_MODE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Read the mode before or after HostLaunchBridge consumes the launch parameter. */
export function currentLaunchMode(): AppLaunchMode {
  const applied = typeof document === "undefined" ? null : normalizeLaunchMode(document.documentElement.getAttribute(LAUNCH_MODE_ATTRIBUTE));
  return applied ?? resolveLaunchMode({
    param: new URL(window.location.href).searchParams.get(LAUNCH_MODE_PARAM),
    stored: readStoredLaunchMode(),
    heuristic: detectLaunchMode(window),
  }).mode;
}

export function isStandaloneDocument(): boolean {
  if (detectLaunchMode(window) === "embedded") return false;
  const declared = parseChromeHints(captureChromeHints()).legacy;
  if (declared !== undefined) return declared === "show";
  // A native web view stays top-level across reloads. A former iframe opened directly is now standalone.
  return currentLaunchMode() !== "native";
}
