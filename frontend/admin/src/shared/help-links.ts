/** Where merchants get help. The site has English pages and Dutch ones; other languages use the English pages. */
export const SUPPORT_EMAIL = 'insignia@optidigi.nl';
const SITE = 'https://insigniacustomizer.com';

export function helpLinks(language: string): { support: string; privacy: string; terms: string } {
  const dutch = language === 'nl';
  return {
    support: `mailto:${SUPPORT_EMAIL}`,
    privacy: dutch ? `${SITE}/nl/privacy` : `${SITE}/privacy`,
    terms: dutch ? `${SITE}/nl/voorwaarden` : `${SITE}/terms`,
  };
}
