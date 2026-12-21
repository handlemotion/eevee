export type ThemeMode = 'system' | 'light' | 'dark';

const THEME_STORAGE_KEY = 'eevee.theme';
export const THEME_CHANGED_EVENT = 'eevee:theme-changed';

export function getStoredTheme(): ThemeMode {
  const saved = localStorage.getItem(THEME_STORAGE_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return 'system';
}

export function getResolvedTheme(): 'light' | 'dark' {
  const explicit = document.documentElement.getAttribute('data-theme');
  if (explicit === 'light' || explicit === 'dark') return explicit;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function applyThemeToDocument(mode: ThemeMode): void {
  const root = document.documentElement;
  root.classList.add('theme-switching');
  if (mode === 'light' || mode === 'dark') {
    root.setAttribute('data-theme', mode);
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } else {
    root.removeAttribute('data-theme');
    localStorage.removeItem(THEME_STORAGE_KEY);
  }
  window.dispatchEvent(new CustomEvent<ThemeMode>(THEME_CHANGED_EVENT, { detail: mode }));
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      root.classList.remove('theme-switching');
    });
  });
}

export function toggleResolvedTheme(): 'light' | 'dark' {
  const next = getResolvedTheme() === 'dark' ? 'light' : 'dark';
  applyThemeToDocument(next);
  return next;
}
