(() => {
  "use strict";

  try {
    const mode = window.localStorage.getItem("webclx:theme-mode");
    const resolved =
      mode === "dark" || mode === "light"
        ? mode
        : window.matchMedia?.("(prefers-color-scheme: dark)")?.matches
          ? "dark"
          : "light";
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved;
  } catch {}

  try {
    const rawTiers = window.localStorage.getItem("webclx:font-size-tiers");
    if (rawTiers) {
      const tiers = JSON.parse(rawTiers);
      if (Array.isArray(tiers) && tiers.length >= 4) {
        const rootStyle = document.documentElement.style;
        rootStyle.setProperty("--font-size-tier-1", `${tiers[0]}rem`);
        rootStyle.setProperty("--font-size-tier-2", `${tiers[1]}rem`);
        rootStyle.setProperty("--font-size-tier-3", `${tiers[2]}rem`);
        rootStyle.setProperty("--font-size-tier-4", `${tiers[3]}rem`);
        const rawScale = window.localStorage.getItem("webclx:terminal-soft-keyboard-scale");
        const scale = Number(rawScale) > 0 ? Number(rawScale) : 1.08;
        rootStyle.setProperty(
          "--terminal-key-font-size",
          `${Math.round(tiers[2] * scale * 100) / 100}rem`,
        );
      }
    }
  } catch {}
})();
