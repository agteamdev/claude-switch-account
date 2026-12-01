/* Applies the theme chosen with the header button before the first paint (loaded from <head>).
   Nothing saved = automatic: popup.css follows the system via prefers-color-scheme. */
try {
  const mode = localStorage.getItem("cmc-theme");
  if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;
} catch {
  // storage unavailable: stay on automatic
}
