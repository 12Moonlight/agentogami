// The theme before the first paint: the crisp light ground by default unless the
// person chose dark or system (components/ui/theme.ts keeps the same rule and key). A classic same-origin script: the production CSP allows it.
(function () {
  // The served chat page loads this with data-fallback="system": nothing stored means the visitor's system theme.
  var script = document.currentScript;
  var fallback = script && script.getAttribute('data-fallback') === 'system' ? 'system' : 'light';
  var theme = 'light';
  try {
    var stored = localStorage.getItem('agentogami_theme');
    if (stored !== 'light' && stored !== 'warm' && stored !== 'dark' && stored !== 'system') stored = fallback;
    if (stored === 'dark' || stored === 'warm') theme = stored;
    else if (stored === 'system') theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch (e) { /* storage blocked: the default */ }
  document.documentElement.setAttribute('data-theme', theme);
})();
