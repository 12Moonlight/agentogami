import { useEffect, useState } from 'react';
export type Theme = 'light' | 'warm' | 'dark' | 'system';
const key = 'agentogami_theme';
const changed = 'agentogami-theme-change';
/** Indigo: light is Studio's default (matching agentogami.com); a stored choice (light, warm, dark or system) wins.
 * public/theme-init.js applies the same rule before the first paint. */
function readTheme(fallback: Theme): Theme {
  try {
    const value = localStorage.getItem(key);
    return value === 'light' || value === 'warm' || value === 'dark' || value === 'system' ? value : fallback;
  }
  catch { return fallback; }
}
/** `fallback` is the theme when nothing is stored: Studio defaults to light; the served chat page passes 'system'. */
export function useTheme(fallback: Theme = 'light') {
  const [theme, setTheme] = useState<Theme>(() => readTheme(fallback));
  useEffect(() => {
    const preference = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const root = document.documentElement;
      const next = theme === 'system' ? (preference.matches ? 'dark' : 'light') : theme;
      if (root.dataset.theme === next) return;
      // Instant switch: no element animates its colours from the old tokens to the new ones (index.css [data-theme-switching]).
      root.setAttribute('data-theme-switching', '');
      root.dataset.theme = next;
      requestAnimationFrame(() => requestAnimationFrame(() => root.removeAttribute('data-theme-switching')));
    };
    apply(); preference.addEventListener('change', apply);
    const storage = (event: StorageEvent) => { if (event.key === key || event.key === null) setTheme(readTheme(fallback)); };
    const local = () => setTheme(readTheme(fallback));   // the top-bar toggle and the Account menu's select stay in step
    window.addEventListener('storage', storage);
    window.addEventListener(changed, local);
    return () => { preference.removeEventListener('change', apply); window.removeEventListener('storage', storage); window.removeEventListener(changed, local); };
  }, [theme, fallback]);
  return [theme, (value: Theme) => {
    setTheme(value);
    try { localStorage.setItem(key, value); } catch { /* Current-session selection still works. */ }
    window.dispatchEvent(new Event(changed));
  }] as const;
}
