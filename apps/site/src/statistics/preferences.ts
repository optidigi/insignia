import { active, answered, choice } from './report';

/** In a cookie for this visit, and with Preferences on also in browser storage, for the next one. */
const name = 'site-theme';

function stored() {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
}
function store(theme: string | null) {
  try {
    if (theme === null) localStorage.removeItem(name);
    else localStorage.setItem(name, theme);
  } catch {}
}
const visit = () => document.cookie.match(`(?:^|; )${name}=(light|dark)`)?.[1];
function keepForVisit(theme: string) {
  document.cookie = `${name}=${theme}; Path=/; Secure; SameSite=Lax`;
}

/** Empty or absent while the device decides. */
export const theme = () => visit() || stored();
export function keepTheme(next: 'light' | 'dark') {
  if (active) keepForVisit(next);
  if (!active || preferences()) store(next);
}
/** The switch is on when browser storage has the entry, also an empty one. Our server doesn't know it. */
export const preferences = () => answered() && choice().made && stored() !== null;
export function keepPreferences(on: boolean) {
  const now = theme() ?? '';
  if (now) keepForVisit(now);
  store(on ? now : null);
}
