import type { AstroCookies } from 'astro';

/** How the dashboard looks on this device. Without a cookie it follows the device. */
export const THEMES = { light: 'Light', dark: 'Dark', device: 'Device' } as const;
export type Theme = keyof typeof THEMES;
const COOKIE = 'theme';
export const isTheme = (value: unknown): value is Theme => typeof value === 'string' && Object.hasOwn(THEMES, value);

export function readTheme(cookies: AstroCookies): Theme {
  const value = cookies.get(COOKIE)?.value;
  return isTheme(value) ? value : 'device';
}
export function writeTheme(cookies: AstroCookies, theme: Theme) {
  if (theme === 'device') cookies.delete(COOKIE, { path: '/' });
  else
    cookies.set(COOKIE, theme, {
      path: '/',
      maxAge: 365 * 24 * 60 * 60,
      httpOnly: true,
      sameSite: 'lax',
      secure: !__SAMPLE__,
    });
}
