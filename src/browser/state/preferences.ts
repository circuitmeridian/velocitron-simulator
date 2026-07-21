export const ANIMATIONS_PREFERENCE_KEY = "velocitron.simulator.animations";

/** Firing-animation preference: localStorage-persisted, defaulting to on. */
export function loadAnimationsEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(ANIMATIONS_PREFERENCE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function storeAnimationsEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      ANIMATIONS_PREFERENCE_KEY,
      enabled ? "true" : "false",
    );
  } catch {
    // Persistence is best-effort; blocked storage must not break firing.
  }
}
